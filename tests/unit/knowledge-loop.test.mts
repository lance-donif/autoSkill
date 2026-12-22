import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as hostBindings from '../../skills/autoskill/app/autoskill/host-bindings.mts';
import * as hostContext from '../../skills/autoskill/app/autoskill/host-context.mts';
import * as knowledge from '../../skills/autoskill/app/autoskill/knowledge.mts';
import * as knowledgeSync from '../../skills/autoskill/app/autoskill/knowledge-sync.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as appMod from '../../skills/autoskill/app/autoskill/server/app.mts';
import * as coverageRoutes from '../../skills/autoskill/app/autoskill/server/coverage-routes.mts';

interface KnowledgeEnvelope {
  text?: string;
  entries_count?: number;
  files?: unknown[];
  hit_keys?: unknown[];
}

interface RuntimeRulesEnvelope {
  frame_maps?: unknown[];
  modal_dismissals?: unknown[];
  nav_prefixes?: unknown[];
}

interface ScanResponse {
  site_knowledge?: KnowledgeEnvelope;
  runtime_rules?: RuntimeRulesEnvelope;
}

interface GenerateResponse extends ScanResponse {
  cases?: Array<{ preconditions: string }>;
}

interface RegressionHintItem {
  key?: string;
  feature?: string;
}

interface RegressionResponse extends ScanResponse {
  regression_hints?: RegressionHintItem[];
}

void describe('Closed-loop knowledge distillation, STAIR retrieval, runtime rules & route wiring', () => {
  let workDir = '';
  let prevWorkspace: string | undefined;
  let server: Server | undefined;
  let app: ReturnType<typeof appMod.createApp> | undefined;
  let baseUrl = '';
  const stubProjectId = 'kb-stub-only';
  const mainProjectId = 'kb-closed-loop';
  const oneEntryProjectId = 'kb-single-entry';

  before(async () => {
    prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
    workDir = mkdtempSync(join(tmpdir(), 'autoskill-kb-loop-'));
    process.env.AUTOSKILL_WORKSPACE = workDir;

    projects.create('Stub Only Project', 'https://stub.example.test', 'web', stubProjectId);
    projects.create('Closed Loop Project', 'https://admin.example.test', 'web', mainProjectId);
    projects.create('Single Entry Project', 'https://tiny.example.test', 'web', oneEntryProjectId);

    const createdApp = appMod.createApp(0);
    app = createdApp;
    const fixture = await startHttpServer((req, res) => {
      paths.withWorkspace(workDir, () => createdApp.handle(req, res));
    });
    server = fixture.server;
    baseUrl = fixture.url;
  });

  after(async () => {
    await closeHttpServer(server);
    // Close the metrics projection cache's recursive fs watcher so the test process can exit cleanly.
    (app?.state as { clearRuntimeCaches?: () => void } | undefined)?.clearRuntimeCaches?.();
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    }
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  void it('returns null/empty cleanly for starter-stub-only projects and invalid inputs', () => {
    assert.equal(knowledgeSync.buildSiteKnowledgeDigest(stubProjectId), null);
    assert.equal(knowledgeSync.buildCompactionSiteQuirks(stubProjectId), null);
    assert.deepEqual(knowledgeSync.lookupRuntimeRules(stubProjectId), {
      modal_dismissals: [],
      frame_maps: [],
      nav_prefixes: [],
    });
    assert.deepEqual(knowledgeSync.queryErrorQuirks(stubProjectId, { route: '/orders', errorCode: 'target_occluded' }), []);

    assert.deepEqual(knowledgeSync.distillModalDismissal('', {}), { updated: false, key: '' });
    assert.deepEqual(knowledgeSync.distillFrameMap(mainProjectId, {}), { updated: false, key: '' });
    assert.deepEqual(knowledgeSync.distillNavPrefix(mainProjectId, {}), { updated: false, key: '' });
    assert.deepEqual(knowledgeSync.distillLoginFlow(mainProjectId, {}), { updated: false, key: '' });
    assert.deepEqual(knowledgeSync.distillFailureQuirk(mainProjectId, {}), { updated: false, key: '' });
    assert.deepEqual(knowledgeSync.distillDiagBug(mainProjectId, {}), { updated: false, key: '' });
  });

  void it('invalidates STAIR LRU cache immediately and matches even a 1-entry KB via queryErrorQuirks', () => {
    // Warm cache on empty/stub project first.
    const beforeHits = knowledgeSync.queryErrorQuirks(oneEntryProjectId, {
      route: '/admin/orders',
      errorCode: 'target_occluded',
      target: '#layui-layer-shade1',
    });
    assert.equal(beforeHits.length, 0);

    // Distill a single modal rule and immediately query on the very next call.
    const distilled = knowledgeSync.distillModalDismissal(oneEntryProjectId, {
      origin: 'https://tiny.example.test',
      route: '/admin/orders',
      overlaySelector: '#layui-layer-shade1',
      title: '系统公告',
      dismissText: '知道了',
      dismissSelector: '.layui-layer-btn0',
      phase: 'pre_login',
    });
    assert.equal(distilled.updated, true);
    assert.ok(distilled.key.startsWith('modal:'));

    // STAIR direct search sees fresh content immediately without stale cache.
    const stairRes = knowledge.search(oneEntryProjectId, '知道了');
    assert.ok(stairRes.matches.some((m) => m.path === 'quirks.md'));

    // Error-time query reliably returns the 1-entry KB match even with dynamic shade ID.
    const afterHits = knowledgeSync.queryErrorQuirks(oneEntryProjectId, {
      route: '/admin/orders',
      errorCode: 'target_occluded',
      target: '#layui-layer-shade2',
      limit: 2,
    });
    assert.ok(afterHits.length >= 1, `Expected >=1 error quirk match, got ${JSON.stringify(afterHits)}`);
    const firstHit = afterHits[0];
    assert.ok(firstHit);
    assert.equal(firstHit.file, 'quirks.md');
    assert.equal(firstHit.key, distilled.key);
    assert.ok(firstHit.score > 0);
  });

  void it('invalidates STAIR cache immediately after knowledge.write()', async () => {
    const first = knowledge.search(oneEntryProjectId, 'UniqueMarkerAlpha99');
    assert.equal(first.matches.length, 0);

    await knowledge.write(
      oneEntryProjectId,
      'business-rules.md',
      '# 业务规则\n\n## 特殊校验\n包含 UniqueMarkerAlpha99 规则说明。\n',
    );

    const second = knowledge.search(oneEntryProjectId, 'UniqueMarkerAlpha99');
    assert.ok(second.matches.some((m) => m.path === 'business-rules.md'));
  });

  void it('distills all 6 structured kinds with secret scrubbing, digest bounds, compaction summary & runtime rules', () => {
    const mRes = knowledgeSync.distillModalDismissal(mainProjectId, {
      origin: 'https://admin.example.test',
      route: 'https://admin.example.test/admin/index.html',
      overlaySelector: '#layui-layer-shade1',
      title: '登录提示',
      dismissText: '确定',
      dismissSelector: '.layui-layer-btn0',
      phase: 'post_login',
    });
    assert.equal(mRes.updated, true);

    const fRes = knowledgeSync.distillFrameMap(mainProjectId, {
      route: '/admin/goods/lists.html',
      menuPath: ['商品', '商品列表'],
      frameSelector: 'iframe[src*="goods/lists"]',
      frameUrlPattern: '/admin/goods/lists.html',
      verifiedAnchors: ['商品名称', '上架状态'],
    });
    assert.equal(fRes.updated, true);

    const nRes = knowledgeSync.distillNavPrefix(mainProjectId, {
      route: '/admin/goods/lists.html',
      module: '商品管理',
      entryUrl: 'https://admin.example.test/admin/index.html',
      frameSelector: 'iframe[src*="goods/lists"]',
      prefixActions: [
        { action: 'click', text: '商品' },
        { action: 'click', text: '商品列表', value: 'token=mock-secret-xyz' },
      ],
    });
    assert.equal(nRes.updated, true);

    const lRes = knowledgeSync.distillLoginFlow(mainProjectId, {
      entryUrl: 'http://admin.example.test/admin/index.html',
      finalLoginUrl: 'https://admin.example.test/admin/login.html',
      landedUrl: 'https://admin.example.test/admin/index.html',
      postLoginModal: '确定',
      authCaseId: 'TC-UI-LOGIN-1',
    });
    assert.equal(lRes.updated, true);

    const qRes = knowledgeSync.distillFailureQuirk(mainProjectId, {
      route: '/admin/goods/lists.html',
      frame: 'iframe[src*="goods/lists"]',
      errorCode: 'locator_not_found',
      failedTarget: 'button:nth-of-type(3)',
      workingTarget: 'role=button[name="新增商品"]',
      note: '操作列在右侧固定表，password=mock-leak-123 不应落盘',
      overlaySelector: '#layui-layer-shade3',
      dismissText: '关闭',
    });
    assert.equal(qRes.updated, true);

    const bRes = knowledgeSync.distillDiagBug(mainProjectId, {
      route: '/admin/my/password.html',
      httpStatus: 200,
      contentType: 'application/octet-stream',
      symptom: '0-byte binary download instead of HTML page',
      caseId: 'TC-UI-PWD-1',
    });
    assert.equal(bRes.updated, true);

    // Verify secret scrubbing on disk.
    const quirksRaw = readFileSync(knowledge.filePath(mainProjectId, 'quirks.md'), 'utf8');
    const flowsRaw = readFileSync(knowledge.filePath(mainProjectId, 'flows.md'), 'utf8');
    assert.doesNotMatch(quirksRaw, /mock-leak-123/);
    assert.match(quirksRaw, /\[REDACTED\]/);
    assert.doesNotMatch(flowsRaw, /mock-secret-xyz/);
    assert.match(flowsRaw, /\[REDACTED\]/);

    // Verify lookupRuntimeRules filtering & dynamic Layui shade matching.
    const rules = knowledgeSync.lookupRuntimeRules(mainProjectId, {
      url: 'https://admin.example.test/admin/goods/lists.html',
      overlaySelector: '#layui-layer-shade9',
    });
    assert.ok(rules.modal_dismissals.length >= 1);
    assert.ok(rules.modal_dismissals.some((m) => m.dismiss_text === '关闭' || m.dismiss_text === '确定'));
    assert.equal(rules.frame_maps.length, 1);
    const firstFrame = rules.frame_maps[0];
    assert.ok(firstFrame);
    assert.equal(firstFrame.frame_selector, 'iframe[src*="goods/lists"]');
    assert.equal(rules.nav_prefixes.length, 1);
    const firstNav = rules.nav_prefixes[0];
    assert.ok(firstNav && Array.isArray(firstNav.prefix_actions));
    assert.equal(firstNav.prefix_actions.length, 2);

    // Verify bounded inline site digest.
    const digest = knowledgeSync.buildSiteKnowledgeDigest(mainProjectId, {
      url: 'https://admin.example.test/admin/goods/lists.html',
      maxChars: 360,
    });
    assert.ok(digest);
    assert.ok(typeof digest.text === 'string' && digest.text.length <= 360, `Expected digest <= 360 chars, got ${String(digest.text)}`);
    assert.ok(typeof digest.entries_count === 'number' && digest.entries_count >= 1);
    assert.ok(Array.isArray(digest.files) && digest.files.length >= 1);
    assert.ok(Array.isArray(digest.hit_keys) && digest.hit_keys.length >= 1);

    // Verify compact compaction site_quirks string.
    const compact = knowledgeSync.buildCompactionSiteQuirks(mainProjectId, { maxChars: 240 });
    assert.ok(typeof compact === 'string');
    assert.ok(compact.length > 0 && compact.length <= 240);
    assert.match(compact, /弹窗|子帧|缺陷/);
  });

  void it('syncCaseKnowledge distills failures even when publishedIds is empty and distills login_flow when login publishes', async () => {
    await knowledgeSync.syncCaseKnowledge(mainProjectId, {
      submitted: [{
        case_id: 'TC-FAIL-1',
        module: '订单管理',
        title: '冷启动回放被遮挡',
        start_url: 'https://admin.example.test/admin/order/lists.html',
      }],
      publishedIds: [],
      landedUrl: 'https://admin.example.test/admin/order/lists.html',
      failure: {
        error_code: 'target_occluded',
        failed_target: 'css=#search-btn',
        overlay_selector: '#layui-layer-shade5',
        dismiss_text: '知道了',
        reason: 'Element occluded by notice modal',
      },
    });

    const failHits = knowledgeSync.queryErrorQuirks(mainProjectId, {
      route: '/admin/order/lists.html',
      errorCode: 'target_occluded',
      target: '#search-btn',
    });
    assert.ok(failHits.length >= 1);

    await knowledgeSync.syncCaseKnowledge(mainProjectId, {
      submitted: [{
        case_id: 'TC-AUTH-1',
        module: '认证',
        title: '后台登录',
        as_login: true,
        entry_url: 'http://admin.example.test/admin/index.html',
        start_url: 'https://admin.example.test/admin/login.html',
      }],
      publishedIds: ['TC-AUTH-1'],
      landedUrl: 'https://admin.example.test/admin/index.html',
    });

    const flowsRaw = readFileSync(knowledge.filePath(mainProjectId, 'flows.md'), 'utf8');
    assert.match(flowsRaw, /"kind":"login_flow"/);
    assert.match(flowsRaw, /TC-AUTH-1/);

    const regHints = knowledge.queryRegressionHints(mainProjectId, { case_id: 'TC-AUTH-1' });
    assert.equal(regHints.length, 1);
  });

  void it('host-context fixes refs.knowledge route and attaches bounded site_quirks', async () => {
    const host = 'dsh';
    const hostSessionId = 'sess-kb-ctx-1';
    const created = hostBindings.upsert({
      host,
      host_session_id: hostSessionId,
      idempotency_key: 'kb-bind-main',
      project_id: mainProjectId,
      task_session_id: 'task-kb-1',
      label: 'KB Context Test',
    }, workDir);

    const ctx = await hostContext.read(host, hostSessionId, {
      bindingId: created.binding.id,
      root: workDir,
    });
    assert.ok('refs' in ctx && 'site_quirks' in ctx);
    const ctxRefs = ctx.refs as Record<string, unknown>;
    assert.equal(ctxRefs.knowledge, `/api/projects/${mainProjectId}/knowledge`);
    assert.ok(typeof ctx.site_quirks === 'string');
    assert.ok(ctx.site_quirks.length > 0 && ctx.site_quirks.length <= 300);

    // Stub-only project yields site_quirks === null.
    const stubBinding = hostBindings.upsert({
      host,
      host_session_id: 'sess-kb-stub',
      idempotency_key: 'kb-bind-stub',
      project_id: stubProjectId,
      task_session_id: 'task-stub-1',
      label: 'Stub Context Test',
    }, workDir);
    const stubCtx = await hostContext.read(host, 'sess-kb-stub', {
      bindingId: stubBinding.binding.id,
      root: workDir,
    });
    assert.ok('refs' in stubCtx && 'site_quirks' in stubCtx);
    const stubCtxRefs = stubCtx.refs as Record<string, unknown>;
    assert.equal(stubCtxRefs.knowledge, `/api/projects/${stubProjectId}/knowledge`);
    assert.equal(stubCtx.site_quirks, null);
  });

  void it('coverage-routes wires regression hints into regression.prepare and runtime rules into inventory & design.generate', async () => {
    // 1. Ingest discovery via POST /inventory/scan -> gets site_knowledge & runtime_rules.
    const scanRes = await fetch(`${baseUrl}/api/projects/${mainProjectId}/inventory/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://admin.example.test/admin/goods/lists.html',
        module: '商品管理',
        pages: [{
          url: 'https://admin.example.test/admin/goods/lists.html',
          module: '商品管理',
          visible_controls: [
            { feature_id: 'F_GOODS_ADD', role: 'button', label: '新增商品', selector: '#add-goods' },
          ],
        }],
      }),
    });
    assert.equal(scanRes.status, 200);
    const scanBody = (await scanRes.json()) as ScanResponse;
    assert.ok(scanBody.site_knowledge?.text);
    assert.ok((scanBody.runtime_rules?.frame_maps?.length ?? 0) >= 1);

    // 2. GET /inventory also injects fresh site_knowledge & runtime_rules.
    const invRes = await fetch(`${baseUrl}/api/projects/${mainProjectId}/inventory`);
    assert.equal(invRes.status, 200);
    const invBody = (await invRes.json()) as ScanResponse;
    assert.ok((invBody.site_knowledge?.entries_count ?? 0) >= 1);
    assert.ok((invBody.runtime_rules?.modal_dismissals?.length ?? 0) >= 1);

    // 3. POST /design/generate enriches synthesized cases and returns site_knowledge & runtime_rules.
    const genRes = await fetch(`${baseUrl}/api/projects/${mainProjectId}/design/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: '/admin/goods/lists.html' }),
    });
    assert.equal(genRes.status, 200);
    const genBody = (await genRes.json()) as GenerateResponse;
    assert.ok(genBody.site_knowledge?.text);
    assert.ok((genBody.runtime_rules?.frame_maps?.length ?? 0) >= 1);
    assert.ok((genBody.cases?.length ?? 0) >= 1);
    const firstCase = genBody.cases?.[0];
    assert.ok(firstCase);
    assert.match(firstCase.preconditions, /弹窗处理|目标子帧|可复用导航前缀/);

    // 4. POST /regression/prepare queries regression-hints.md and returns regression_hints + knowledge envelope.
    await knowledge.recordRegressionHint(mainProjectId, {
      key: '商品管理:/admin/goods/lists.html',
      feature: 'F_GOODS_ADD',
      module: '商品管理',
      route: '/admin/goods/lists.html',
      case_ids: ['TC-GOODS-1'],
      replay_mode: 'chained_replay',
      status: 'verified',
      summary: '商品新增验证提示',
    });

    const regRes = await fetch(`${baseUrl}/api/projects/${mainProjectId}/regression/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changed_routes: ['/admin/goods/lists.html'] }),
    });
    assert.equal(regRes.status, 200);
    const regBody = (await regRes.json()) as RegressionResponse;
    assert.ok(Array.isArray(regBody.regression_hints));
    assert.ok(regBody.regression_hints.some((h) => h.key === '商品管理:/admin/goods/lists.html'));
    assert.ok(regBody.site_knowledge?.text);
    assert.ok((regBody.runtime_rules?.frame_maps?.length ?? 0) >= 1);

    // Direct function check works identically.
    const directReg = paths.withWorkspace(workDir, () => coverageRoutes.handleRegressionPrepare(mainProjectId, {
      changed_features: ['F_GOODS_ADD'],
    }));
    const directHints = Array.isArray(directReg.regression_hints)
      ? (directReg.regression_hints as RegressionHintItem[])
      : [];
    assert.ok(directHints.some((h) => h.feature === 'F_GOODS_ADD'));
  });
});
