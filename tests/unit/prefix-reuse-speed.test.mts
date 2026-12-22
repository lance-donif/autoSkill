import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as candidatePublication from '../../skills/autoskill/app/autoskill/candidate-publication.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as compiler from '../../skills/autoskill/app/autoskill/recorder/compile.mts';
import * as session from '../../skills/autoskill/app/autoskill/recorder/session.mts';
import * as ui from '../../skills/autoskill/app/autoskill/replay/ui.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';

function withTempWorkspace<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'as-prefix-speed-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void describe('recorder/session.mjs: live reuse guard, HTTP->HTTPS upgrade & WAN waitReady', () => {
  void it('never reuses live browser when stateFile must be applied or live page has password input', () => {
    const rec = { project_id: '', steps: [], refs: {}, as_login: false, setup_cases: [] };
    assert.equal(session.shouldReuseLiveBrowser(rec, '/tmp/state.json'), false);
    assert.equal(session.shouldReuseLiveBrowser(rec, null, { url: 'https://admin.example.test/login', state: 'ready', password: true }), false);
    assert.equal(session.shouldReuseLiveBrowser({ project_id: '', steps: [], refs: {}, as_login: true, setup_cases: [] }, null, { url: 'https://admin.example.test/login', state: 'ready', password: false }), false);
    assert.equal(session.shouldReuseLiveBrowser({ project_id: '', steps: [], refs: {}, as_login: false, setup_cases: [{ case_id: 'TC-UI-001' }] }, null), false);
    assert.equal(session.shouldReuseLiveBrowser(rec, null, { url: 'https://admin.example.test/dashboard', state: 'ready', password: false }), true);
  });

  void it('supports HTTP->HTTPS upgrade in sameOriginOrHttpsUpgrade and relative()', () => {
    assert.equal(session.sameOriginOrHttpsUpgrade('https://admin.example.test/admin/home', 'http://admin.example.test'), true);
    assert.equal(session.sameOriginOrHttpsUpgrade('https://other.example.test/admin/home', 'http://admin.example.test'), false);
    assert.equal(session.relative('https://admin.example.test/admin/home?tab=1', 'http://admin.example.test'), '/admin/home?tab=1');
    assert.equal(session.relative('https://other.example.test/admin/home', 'http://admin.example.test'), 'https://other.example.test/admin/home');
  });

  void it('settles waitReady after interactive quiet window instead of spinning 90s for complete', async () => {
    let calls = 0;
    const page = await session.waitReady(90, '', {
      getState: () => {
        calls += 1;
        return { url: 'https://admin.example.test/dashboard', state: 'interactive', password: false };
      },
      sleep: () => new Promise((r) => setTimeout(r, 15)),
      interactiveSettleMs: 30,
      maxSeconds: 2,
    });
    assert.equal(page.state, 'interactive');
    assert.ok(calls >= 2);
    assert.notEqual(page.slow, true);
  });
});

void describe('recorder/compile.mjs: recording-observation poisoning & self-contained prefix compilation', () => {
  void it('computes recording_result.status from surviving/final effective assertions rather than superseded exploratory failures', () => {
    withTempWorkspace((root: string) => {
      const proj = projects.create('compile-obs-demo', 'https://admin.example.test', 'web', null, root);
      const prevCwd = process.cwd();
      try {
        // Test via direct build with exploratory failure followed by passing final assertion.
        const rec = {
          project_id: proj.id,
          session_id: 'sess-1',
          started_at: new Date().toISOString(),
          start_url: '/admin',
          rand: 'abc123',
          steps: [
            { action: 'click', locators: [{ by: 'text', value: '商品列表' }] },
            {
              assertion: 'contains',
              locators: [{ by: 'css', value: 'body' }],
              expected: '商品名称',
              recording_result: { passed: false, actual: '未找到元素' },
            },
            {
              assertion: 'contains',
              locators: [{ by: 'css', value: '.table-header' }],
              expected: '商品名称',
              recording_result: { passed: true, actual: '商品名称' },
            },
          ],
          prefix_actions: [
            { action: 'click', locators: [{ by: 'text', value: '商品' }] },
          ],
          prefix_start_url: '/admin/index',
          nav_prefix: { route: '/admin/goods', frame_selector: 'iframe[src*="/admin/goods"]' },
          test_case_document: {
            module: '商品管理',
            description: '查看商品列表',
            preconditions: '已登录后台',
            steps: ['进入商品列表'],
            expected: '展示商品名称列',
          },
        };
        const [effectiveStart, merged, prependedCount] = compiler.applySharedPrefix(
          '/admin',
          [{ action: 'click', locators: [{ by: 'text', value: '商品列表' }] }],
          rec,
          [],
        );
        assert.equal(effectiveStart, '/admin/index');
        assert.equal(prependedCount, 1);
        assert.equal(merged.length, 2);
        assert.equal((merged[0]?.locators as Array<{ value?: string }> | undefined)?.[0]?.value, '商品');

        // Re-applying same prefix does not duplicate it.
        const [, mergedAgain, dupCount] = compiler.applySharedPrefix('/admin/index', merged, rec, []);
        assert.equal(dupCount, 0);
        assert.equal(mergedAgain.length, 2);

        const detail = compiler.buildReplayEvidenceDetail(merged, rec.steps.slice(1));
        assert.equal(detail.assertions_total, 1);
        assert.equal(detail.assertions_passed, 1);
        assert.equal(detail.evidence_complete, true);
      } finally {
        process.chdir(prevCwd);
      }
    });
  });
});

void describe('replay/ui.mjs: async post-enter modal dismissal, WAN locator_healed guard & KB runtime auto-apply', () => {
  void it('polls asynchronously for post-enter modals in dismissPostEnterActions', async () => {
    let checks = 0;
    let clicked = 0;
    const driver = {
      count: () => {
        checks += 1;
        return checks >= 3 ? 1 : 0;
      },
      read: async () => true,
      act: (_loc: unknown, op: string) => {
        if (op === 'click') clicked += 1;
      },
    } as unknown as Parameters<typeof ui.dismissPostEnterActions>[0];
    const dismissed = await ui.dismissPostEnterActions(
      driver,
      [{ action: 'click', locators: [{ by: 'text', value: '确定' }] }],
      { settleMs: 600, pollMs: 20 },
    );
    assert.equal(dismissed, 1);
    assert.equal(clicked, 1);
    assert.ok(checks >= 3);
  });

  void it('does not emit false locator_healed when candidates[0] also matches after WAN latency', async () => {
    let primaryCalls = 0;
    const driver = {
      count: (loc: { by?: string }) => {
        if (loc.by === 'testid') {
          primaryCalls += 1;
          // Fail on initial call, then become ready by the time fallback re-check runs.
          return primaryCalls >= 2 ? 1 : 0;
        }
        return 1;
      },
      visibleCount: async () => 1,
    } as unknown as Parameters<typeof ui.chooseLocator>[0];
    const step = {
      action: 'click',
      locators: [
        { by: 'testid', value: 'submit-btn' },
        { by: 'text', value: '提交' },
      ],
    };
    // need=false probes full pool immediately -> candidate[1] matches -> primary re-check succeeds -> returns index 0!
    const [chosen, idx] = await ui.chooseLocator(driver, step, 0.2, false, { forAction: true });
    assert.equal(idx, 0);
    assert.ok(chosen);
    assert.equal(chosen.by, 'testid');
  });

  void it('auto-applies KB modal_dismiss rule on TARGET_OCCLUDED, retries once, and logs kb_applied', async () => {
    let overlayVisible = true;
    let targetClicks = 0;
    let dismissClicks = 0;
    const driver = {
      url: async () => 'https://admin.example.test/admin/index',
      goto: () => undefined,
      screenshot: () => undefined,
      count: (loc: { value?: string }) => {
        if (loc.value === '.mock-modal-shade') return overlayVisible ? 1 : 0;
        if (loc.value === '.mock-modal-ok' || loc.value === '确定') return overlayVisible ? 1 : 0;
        return 1;
      },
      visibleCount: async () => 1,
      read: (loc: { value?: string }, what: string) => {
        if (what === 'visible') {
          if (loc.value === '.mock-modal-shade') return overlayVisible;
          return true;
        }
        if (what === 'text' && loc.value === '.mock-modal-shade') return '系统提示 确定';
        return '商品管理';
      },
      act: (loc: { value?: string }, op: string) => {
        if (op !== 'click') return;
        if (loc.value === '.mock-modal-ok' || loc.value === '确定') {
          dismissClicks += 1;
          overlayVisible = false;
          return;
        }
        targetClicks += 1;
        if (overlayVisible) {
          throw new ui.StepError(ui.TARGET_OCCLUDED, '元素中心点被遮罩或弹窗（div.mock-modal-shade）拦截');
        }
      },
    } as unknown as Parameters<typeof ui._runFlow>[0];
    const lookupRuntimeRules = () => ({
      modal_dismissals: [{
        key: 'post-login-notice',
        overlay_selector: '.mock-modal-shade',
        title: '系统提示',
        dismiss_text: '确定',
        dismiss_selector: '.mock-modal-ok',
        phase: 'post_login',
      }],
      frame_maps: [],
      nav_prefixes: [],
    });
    const outcome = await ui._runFlow(
      driver,
      {
        start_url: '/admin/index',
        actions: [
          { action: 'click', locators: [{ by: 'text', value: '商品管理' }] },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'text', value: '商品管理' }], expected: '商品管理' },
        ],
      },
      { base_url: 'https://admin.example.test', allowed_origins: ['https://admin.example.test'], timeout_seconds: 5 },
      join(tmpdir(), 'as-kb-ev'),
      'shot.png',
      { projectId: 'proj-kb', lookupRuntimeRules },
    );
    assert.equal(outcome.status, 'Pass');
    assert.equal(dismissClicks, 1);
    assert.equal(targetClicks, 2);
    assert.ok(Array.isArray(outcome.kb_applied));
    assert.deepEqual(outcome.kb_applied[0], {
      kind: 'modal_dismiss',
      key: 'post-login-notice',
      action: '.mock-modal-ok',
    });
    const clickStep = outcome.steps?.find((s) => s.action_index === 0);
    assert.ok(clickStep);
    assert.deepEqual(clickStep.kb_applied, {
      kind: 'modal_dismiss',
      key: 'post-login-notice',
      action: '.mock-modal-ok',
    });
  });

  void it('does NOT auto-dismiss an overlay whose text mismatches the registered KB title (regression guard)', async () => {
    let overlayVisible = true;
    let dismissClicks = 0;
    const driver = {
      url: async () => 'https://admin.example.test/admin/index',
      goto: () => undefined,
      screenshot: () => undefined,
      count: (loc: { value?: string }) => {
        if (loc.value === '.mock-modal-shade') return overlayVisible ? 1 : 0;
        if (loc.value === '.mock-modal-ok' || loc.value === '确定') return overlayVisible ? 1 : 0;
        return 1;
      },
      visibleCount: async () => 1,
      read: (loc: { value?: string }, what: string) => {
        if (what === 'visible') {
          if (loc.value === '.mock-modal-shade') return overlayVisible;
          return true;
        }
        // Same selector as the registered notice, but an error dialog reusing it.
        if (what === 'text' && loc.value === '.mock-modal-shade') return '错误 会话已过期 关闭';
        return '商品管理';
      },
      act: (loc: { value?: string }, op: string) => {
        if (op !== 'click') return;
        if (loc.value === '.mock-modal-ok' || loc.value === '确定') {
          dismissClicks += 1;
          overlayVisible = false;
          return;
        }
        if (overlayVisible) {
          throw new ui.StepError(ui.TARGET_OCCLUDED, '元素中心点被遮罩或弹窗（div.mock-modal-shade）拦截');
        }
      },
    } as unknown as Parameters<typeof ui._runFlow>[0];
    const lookupRuntimeRules = () => ({
      modal_dismissals: [{
        key: 'post-login-notice',
        overlay_selector: '.mock-modal-shade',
        title: '系统提示',
        dismiss_text: '确定',
        dismiss_selector: '.mock-modal-ok',
        phase: 'post_login',
      }],
      frame_maps: [],
      nav_prefixes: [],
    });
    const outcome = await ui._runFlow(
      driver,
      {
        start_url: '/admin/index',
        actions: [{ action: 'click', locators: [{ by: 'text', value: '商品管理' }] }],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'text', value: '商品管理' }], expected: '商品管理' },
        ],
      },
      { base_url: 'https://admin.example.test', allowed_origins: ['https://admin.example.test'], timeout_seconds: 5 },
      join(tmpdir(), 'as-kb-ev-neg'),
      'shot.png',
      { projectId: 'proj-kb', lookupRuntimeRules },
    );
    assert.equal(dismissClicks, 0, 'mismatched-title overlay must not be silently dismissed');
    assert.notEqual(outcome.status, 'Pass');
  });

  void it('prefers registered visible KB frame_map during frame_enter', async () => {
    let enteredLocator: unknown = null;
    const driver = {
      url: async () => 'https://admin.example.test/admin/index',
      count: async (loc: { value?: string }) => (loc.value === 'iframe[src*="/admin/goods"]' ? 1 : 0),
      read: async () => true,
      enterFrame: (loc: unknown) => { enteredLocator = loc; },
    } as unknown as Parameters<typeof ui.perform>[0];
    const applied: Array<{ kind?: string }> = [];
    await ui.perform(
      driver,
      { action: 'frame_enter', frame_url: '/admin/goods/list', locators: [{ by: 'css', value: 'iframe:nth-of-type(3)' }] },
      'https://admin.example.test',
      ['https://admin.example.test'],
      5,
      null,
      null,
      {
        projectId: 'proj-kb',
        applied: applied as unknown as NonNullable<Parameters<typeof ui.perform>[7]>['applied'],
        lookupRuntimeRules: () => ({
          modal_dismissals: [],
          frame_maps: [{
            key: 'goods-frame',
            route: '/admin/goods',
            frame_selector: 'iframe[src*="/admin/goods"]',
            frame_url_pattern: '/admin/goods',
          }],
          nav_prefixes: [],
        }),
      },
    );
    assert.deepEqual(enteredLocator, { by: 'css', value: 'iframe[src*="/admin/goods"]' });
    assert.equal(applied.length, 1);
    assert.equal(applied[0]?.kind, 'frame_map');
  });
});

void describe('runner.mjs: HTTP->HTTPS sameUrl, login redirect detection, heal race guard, parallel auth & prefix grouping', () => {
  void it('matches HTTP->HTTPS upgrades in sameUrl and detects common login redirects', () => {
    assert.equal(runner.sameUrl('http://admin.example.test/admin', 'https://admin.example.test/admin/'), true);
    assert.equal(runner.sameUrl('https://admin.example.test/admin', 'https://other.example.test/admin'), false);

    const loginCase = { id: 'TC-LOGIN', extensions: { automation: { start_url: '/admin' } } };
    const targetCase = { id: 'TC-TARGET', extensions: { automation: { start_url: '/admin/goods' } } };
    assert.equal(runner.isRedirectedToLoginUrl('https://admin.example.test/admin/account/login.html', loginCase, targetCase), true);
    assert.equal(runner.isRedirectedToLoginUrl('https://admin.example.test/admin/goods', loginCase, targetCase), false);
  });

  void it('blocks in-place locator-heal promotion during candidate verification or for prerequisite rows', () => {
    assert.equal(runner.shouldPromoteHealedLocator({ id: 'r1', project_id: 'p1', engine: 'playwright', status: 'Pass', trigger: 'candidate' }), false);
    assert.equal(runner.shouldPromoteHealedLocator({ id: 'r1', project_id: 'p1', engine: 'playwright', status: 'Pass', trigger: 'login' }), false);
    assert.equal(runner.shouldPromoteHealedLocator({ id: 'r1', project_id: 'p1', engine: 'playwright', status: 'Pass', trigger: 'manual', publication: { complete: false } }), false);
    assert.equal(runner.shouldPromoteHealedLocator({ id: 'r1', project_id: 'p1', engine: 'playwright', status: 'Pass', trigger: 'manual' }, { prerequisite: 1 }), false);
    assert.equal(runner.shouldPromoteHealedLocator({ id: 'r1', project_id: 'p1', engine: 'playwright', status: 'Pass', trigger: 'manual' }, { prerequisite: 0 }), true);
  });

  void it('unlocks parallel replay for read-only logged-in cases depending only on auth.ui_case and groups matching nav prefixes', () => {
    const baseSession = {
      mixed: false,
      run: { engine: 'playwright', headed: false },
      auth: { ui_case: 'TC-UI-LOGIN' },
      environment: { login_required: true },
      config: { base_url: 'https://admin.example.test' },
      cases: {} as Record<string, unknown>,
    } as unknown as Parameters<typeof runner.isParallelizableUiCase>[2];
    const makeReadCase = (id: string, assertText: string, deps: string[] = ['TC-UI-LOGIN']) => ({
      id,
      kind: 'ui',
      risk: 'read',
      extensions: {
        depends_on: deps,
        automation: {
          start_url: '/admin',
          actions: [
            { action: 'click', locators: [{ by: 'text', value: '商品' }] },
            { action: 'click', locators: [{ by: 'text', value: '商品列表' }] },
            { action: 'frame_enter', frame_url: '/admin/goods', locators: [{ by: 'css', value: 'iframe[src*="/admin/goods"]' }] },
          ],
          assertions: [
            { assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: assertText },
          ],
        },
      },
    });
    const readA = makeReadCase('TC-UI-001', '商品名称');
    const readB = makeReadCase('TC-UI-002', '发布商品');
    const writeCase = { ...makeReadCase('TC-UI-003', '保存成功'), risk: 'write' };
    const multiDepCase = makeReadCase('TC-UI-004', '详情', ['TC-UI-LOGIN', 'TC-UI-003']);
    (baseSession as unknown as { cases: Record<string, unknown> }).cases = {
      'TC-UI-001': readA, 'TC-UI-002': readB, 'TC-UI-003': writeCase, 'TC-UI-004': multiDepCase,
    };

    assert.equal(runner.isParallelizableUiCase(readA, false, baseSession), true);
    assert.equal(runner.isParallelizableUiCase(readB, false, baseSession), true);
    assert.equal(runner.isParallelizableUiCase(writeCase, false, baseSession), false);
    assert.equal(runner.isParallelizableUiCase(multiDepCase, false, baseSession), false);

    const groups = runner.groupParallelCasesByPrefix([['TC-UI-001', false], ['TC-UI-002', false]], baseSession);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.prefixLength, 3);
    assert.deepEqual(groups[0]?.entries.map(([id]) => id), ['TC-UI-001', 'TC-UI-002']);
  });
});

void describe('candidate-publication.mjs: session reuse forceLogin, non-poisoned Flaky verdict & KB distillation', () => {
  void it('skips redundant forceLogin when auth.ui_case is already active, but keeps forceLogin when verifying auth.ui_case', () => {
    withTempWorkspace((root: string) => {
      const proj = projects.create('pub-login-reuse', 'https://admin.example.test', 'web', null, root);
      const projId = String(proj.id);
      const loginCase = builder.ui_case(
        'TC-UI-001',
        '后台登录',
        {
          start_url: '/login',
          actions: [{ action: 'click', locators: [{ by: 'text', value: '登录' }] }],
          assertions: [{ assertion: 'url_contains', expected: '/admin' }],
        },
        { module: '登录', category: '登录' },
      );
      loginCase.requirement_ids = ['REQ-LOGIN'];
      const loginCaseRecord = loginCase as unknown as Parameters<typeof projects.saveCases>[1][number];
      projects.syncRequirementRecords(projId, [{ id: 'REQ-LOGIN', module: '登录', title: '后台登录', source: 'spec' }], { root });
      projects.saveCases(projId, [loginCaseRecord], { root });
      projects.setAuth(projId, { ui_case: 'TC-UI-001' }, root);

      const bizTask = {
        id: 't-biz',
        project_id: projId,
        auth: { ui_case: 'TC-UI-001' },
        cases: [{ id: 'TC-UI-002', kind: 'ui' }],
        batches: [],
        expected_hashes: {},
      };
      assert.equal(candidatePublication.shouldForceLoginForCandidateJob(bizTask, { kind: 'ui', ready: ['TC-UI-002'] }, { root }), false);

      const loginTask = {
        id: 't-login',
        project_id: projId,
        auth: { ui_case: 'TC-UI-001' },
        cases: [loginCaseRecord],
        batches: [],
        expected_hashes: {},
      } as unknown as Parameters<typeof candidatePublication.shouldForceLoginForCandidateJob>[0];
      assert.equal(candidatePublication.shouldForceLoginForCandidateJob(loginTask, { kind: 'ui', ready: ['TC-UI-001'] }, { root }), true);
    });
  });

  void it('does not mark candidate Flaky when cold-start replay passes 100% despite exploratory recording failure', () => {
    const cand = {
      id: 'TC-UI-018',
      kind: 'ui',
      extensions: {
        recording_result: { status: 'Fail' },
        automation: {
          start_url: '/admin',
          actions: [{ action: 'click', locators: [{ by: 'text', value: '优惠券' }] }],
          assertions: [{ assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: '新增优惠券' }],
        },
      },
    };
    const passReport = candidatePublication.evaluateStabilityRuns(
      cand,
      [{ status: 'Pass', business_status: 'Pass' }],
      { requiredRuns: 1, checkRecordingFailure: true },
    );
    assert.equal(passReport.grade, candidatePublication.STABILITY_GRADES.VERIFIED);

    const failReport = candidatePublication.evaluateStabilityRuns(
      cand,
      [{ status: 'Fail', business_status: 'Fail' }],
      { requiredRuns: 1, checkRecordingFailure: true },
    );
    assert.equal(failReport.grade, candidatePublication.STABILITY_GRADES.BROKEN);
  });

  void it('distills login flow, nav prefix, and failure quirks into knowledgeSync on completion', () => {
    const calls: {
      login: Array<Record<string, unknown>>;
      prefix: Array<Record<string, unknown>>;
      quirk: Array<Record<string, unknown>>;
    } = { login: [], prefix: [], quirk: [] };
    const mockKb = {
      distillLoginFlow: (pid: string, payload: Record<string, unknown>) => calls.login.push({ pid, ...payload }),
      distillNavPrefix: (pid: string, payload: Record<string, unknown>) => calls.prefix.push({ pid, ...payload }),
      distillFailureQuirk: (pid: string, payload: Record<string, unknown>) => calls.quirk.push({ pid, ...payload }),
    };
    const task = {
      id: 't-kb',
      project_id: 'proj-kb-distill',
      auth: { ui_case: 'TC-UI-001' },
      batches: [],
      expected_hashes: {},
      cases: [
        {
          id: 'TC-UI-001',
          kind: 'ui',
          extensions: {
            as_login: true,
            login_landing_path: '/admin/index',
            automation: {
              start_url: '/admin/login',
              actions: [
                { action: 'fill', locators: [{ by: 'css', value: '#pwd' }], value: 'secret' },
                { action: 'click', locators: [{ by: 'text', value: '登录' }] },
                { action: 'click', locators: [{ by: 'text', value: '确定' }] },
              ],
            },
          },
        },
        {
          id: 'TC-UI-002',
          kind: 'ui',
          module: '商品',
          extensions: {
            automation: {
              start_url: '/admin/index',
              actions: [
                { action: 'click', locators: [{ by: 'text', value: '商品' }] },
                { action: 'frame_enter', frame_url: '/admin/goods', locators: [{ by: 'css', value: 'iframe[src*="/admin/goods"]' }] },
              ],
            },
          },
        },
        {
          id: 'TC-UI-003',
          kind: 'ui',
          extensions: {
            automation: { start_url: '/admin/index', actions: [{ action: 'click', locators: [{ by: 'text', value: '订单' }] }] },
          },
        },
      ],
    };
    candidatePublication.distillCandidateOutcomeToKb(
      task,
      { case_ids: ['TC-UI-001', 'TC-UI-002', 'TC-UI-003'], run_ids: [] } as unknown as Parameters<typeof candidatePublication.distillCandidateOutcomeToKb>[1],
      { published_ids: ['TC-UI-001', 'TC-UI-002'], unpublished: { 'TC-UI-003': 'target_occluded（div.mock-shade）' } },
      { kbMod: mockKb },
    );
    assert.equal(calls.login.length, 1);
    assert.equal(calls.login[0]?.landedUrl, '/admin/index');
    assert.equal(calls.prefix.length, 1);
    assert.equal(calls.prefix[0]?.frameSelector, 'iframe[src*="/admin/goods"]');
    assert.equal(calls.quirk.length, 1);
    assert.equal(calls.quirk[0]?.overlaySelector, 'div.mock-shade');
  });

  void it('deduplicates and flushes deferred plan sync folders at batch end', async () => {
    const synced: Array<{ runId?: string }> = [];
    const mockPlan = {
      sync: (opts: { runId?: string }) => synced.push(opts),
      bindExecution: () => undefined,
    };
    const result = await candidatePublication.flushDeferredPlanSync(
      [
        ['/mock/plans/a', 'run-1'],
        ['/mock/plans/a', 'run-2'],
        ['/mock/plans/b', 'run-3'],
      ],
      { planMod: mockPlan },
    );
    assert.deepEqual(result, ['/mock/plans/a', '/mock/plans/b']);
    assert.equal(synced.length, 2);
    assert.equal(synced[0]?.runId, 'run-2');
    assert.equal(synced[1]?.runId, 'run-3');
  });
});

void describe('browser-draft.mjs: pre-freeze modal dismissal & reusable route prefix preservation', () => {
  void it('allows dismissing notice/announcement modals pre-freeze while still blocking formal business writes', () => {
    withTempWorkspace((root: string) => {
      const proj = projects.create('modal-gate-demo', 'https://admin.example.test', 'web', null, root);
      const projId = String(proj.id);
      const draft = {
        session: 'sess-modal',
        project_id: projId,
        start_url: 'https://admin.example.test/admin/',
        last_url: 'https://admin.example.test/admin/',
        steps: [],
        refs: {
          e10: { role: 'button', name: '确定' },
          e11: { role: 'button', name: '知道了' },
          e12: { role: 'button', name: '提交订单' },
        },
      } as unknown as NonNullable<Parameters<typeof browserDraft.assertFormalBrowserWriteAllowed>[3]>['draft'];
      const ok1 = browserDraft.assertFormalBrowserWriteAllowed('sess-modal', 'click', ['click', '@e10'], {
        draft, projectId: projId, root,
      });
      assert.equal(ok1.allowed, true);
      assert.equal(ok1.modal_dismiss, true);

      const ok2 = browserDraft.assertFormalBrowserWriteAllowed('sess-modal', 'click', ['click', '.layui-layer-btn0'], {
        draft, projectId: projId, root,
      });
      assert.equal(ok2.allowed, true);

      assert.throws(
        () => browserDraft.assertFormalBrowserWriteAllowed('sess-modal', 'click', ['click', '@e12'], {
          draft, projectId: projId, root,
        }),
        (err: unknown) => (err as { code?: string }).code === 'DESIGN_NOT_FROZEN',
      );
    });
  });

  void it('preserves reusable path and entry prefixes across same-origin --plan switches and exposes prefix helpers', () => {
    withTempWorkspace((root: string) => {
      const sess = 'sess-prefix';
      browserDraft.recordRawStep(sess, ['open', 'https://admin.example.test/admin/index'], { root });
      browserDraft.setPath(sess, { case_id: 'TC-NAV-001', route: '/admin/index', via_frame: true }, { root });
      browserDraft.setEntry(sess, {
        route: '/admin/index',
        frame_selector: 'iframe[src*="/admin/goods"]',
        actions: [
          { action: 'click', locators: [{ by: 'text', value: '商品' }] },
          { action: 'frame_enter', frame_url: '/admin/goods', locators: [{ by: 'css', value: 'iframe[src*="/admin/goods"]' }] },
        ],
      }, { root });

      // Same-origin clearDraft with keepContext preserves reusable prefix.
      browserDraft.clearDraft(sess, { keepContext: true, root });
      const active = browserDraft.getActiveRoutePrefix(sess, { root });
      assert.ok(active?.path);
      assert.equal(active.path.case_id, 'TC-NAV-001');
      assert.equal(active.frame_selector, 'iframe[src*="/admin/goods"]');

      // Switching plan on same origin preserves prefix.
      browserDraft.switchPlanPreservingPrefix(sess, {
        designId: 'TC-UI-020',
        designHash: 'hash-20',
        url: 'https://admin.example.test/admin/index',
        root,
      });
      const afterSwitch = browserDraft.getActiveRoutePrefix(sess, { root });
      assert.ok(afterSwitch);
      assert.equal(afterSwitch.actions.length, 2);

      // Inheriting prefix into another session works cleanly.
      const inherited = browserDraft.inheritRoutePrefix('sess-child', { fromSession: sess, root });
      assert.ok(inherited?.path);
      assert.equal(inherited.path.case_id, 'TC-NAV-001');

      // Explicit restart clears prefix.
      browserDraft.clearDraft(sess, { keepContext: true, explicitRestart: true, root });
      assert.equal(browserDraft.getActiveRoutePrefix(sess, { root }), null);
    });
  });
});
