import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startHttpServer } from '../support/http-harness.mts';
import { describe, test } from 'node:test';
import { boundJson, contextBudget, fitJsonObject } from '../../plugin/context-budget.mts';
import { attachContext } from '../../plugin/host-context.mts';
import { agentIdentity, agentScopeKey, HostService } from '../../plugin/host-service.mts';
import { toolDefinitions } from '../../plugin/host-tools.mts';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import * as caseSubmission from '../../skills/autoskill/app/autoskill/case-submission.mts';
import * as jevExplore from '../../skills/autoskill/app/autoskill/jev-explore.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as pageActions from '../../skills/autoskill/app/autoskill/recorder/page-actions.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { parseRenderedJsonBody } from '../support/dsh-assertions.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

interface MockJevCfg {
  url: string;
  key: string;
  model: string;
  auto: boolean;
}

type JevChooseFn = (
  payload: Record<string, unknown>,
  criteria: Record<string, unknown>,
  keys: string[],
) => string;

async function withMockJevServer<T>(
  chooseFn: JevChooseFn,
  callback: (cfg: MockJevCfg) => Promise<T>,
): Promise<T> {
  const srv = await startHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
    }
    const payload = JSON.parse(raw) as { questions: { next: { criteria: Record<string, unknown> } } };
    const criteria = payload.questions.next.criteria;
    const keys = Object.keys(criteria);
    const picked = chooseFn(payload, criteria, keys);
    const restProb = keys.length > 1 ? 0.08 / (keys.length - 1) : 0;
    const probabilities: Record<string, number> = {};
    for (const key of keys) {
      probabilities[key] = key === picked ? (keys.length > 1 ? 0.92 : 1) : restProb;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'jev-local-v1',
      answers: {
        next: {
          type: 'choice',
          choice: picked,
          confidence: 0.92,
          probabilities,
        },
      },
    }));
  });
  const url = `${srv.url}/jev`;
  try {
    return await callback({ url, key: 'mock-jev-token-local', model: 'jev-local-v1', auto: true });
  } finally {
    await srv.close();
  }
}

function buildOrderTableSnapshot(): string {
  return [
    '- heading "订单履约列表" [ref=e1]',
    '- table "订单列表":',
    '  - row "SO001 张三 待发货 查看详情":',
    '    - cell "SO001"',
    '    - cell "张三"',
    '    - cell "待发货"',
    '    - cell:',
    '      - button "查看详情" [ref=e11]',
    '  - row "SO002 李四 待审核 查看详情":',
    '    - cell "SO002"',
    '    - cell "李四"',
    '    - cell "待审核"',
    '    - cell:',
    '      - button "查看详情" [ref=e22]',
    '  - row "SO003 王五 已完成 查看详情":',
    '    - cell "SO003"',
    '    - cell "王五"',
    '    - cell "已完成"',
    '    - cell:',
    '      - button "查看详情" [ref=e33]',
  ].join('\n');
}

function seedMultiAgentProject(root: string, projectId: string): string[] {
  projects.createProject('十智能体并发商城', 'https://shop.test', '电商', projectId, root);
  platformAccounts.upsertPlatform('shop-plat', {
    name: '商城测试平台',
    login_url: 'https://shop.test/login',
    auth_mode: 'account_password',
  }, root);
  const accountIds: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const accId = `acc-${String(i).padStart(2, '0')}`;
    accountIds.push(accId);
    platformAccounts.upsertAccount(accId, {
      platform_id: 'shop-plat',
      username: `mock_tester_${String(i).padStart(2, '0')}`,
      password: `mock-pass-${String(i).padStart(2, '0')}`,
    }, root);
  }
  projects.updateProject(projectId, {
    environments: [{
      id: 'test-env',
      name: '测试环境',
      base_url: 'https://shop.test',
      platform_id: 'shop-plat',
      account_ids: accountIds,
      default_account_id: accountIds[0],
    }],
    active_environment_id: 'test-env',
  }, root);

  const scenarios = Array.from({ length: 10 }, (_, idx) => ({
    scenario_id: `F01-S${idx + 1}`,
    feature_id: 'F01',
    title: `并发订单核验场景_${idx + 1}`,
    type: '正常',
    expected: '接口返回 200 且状态正确',
  }));
  testingMod.freezeDesignPlan(projectId, {
    features: [{ id: 'F01', feature_id: 'F01', name: '并发订单接口', module: '订单中心' }],
    scenarios,
  }, { taskId: 'default', session: 'default', root });
  return accountIds;
}

void describe('Multi-Agent Isolation, Jev Sliding Bigram Disambiguation, Stale-Ref Guard, and Offline DSH Compatibility', () => {
  void test('T05: filterSnapshotLines supports --grep/--context 3/--offset/--limit and jev-explore recalls "退款" & "审核" from "去退款审核"', async () => {
    const sampleLines = Array.from({ length: 20 }, (_, idx) => {
      if (idx === 8) return '- menuitem "售后退款中心" [ref=e9]';
      if (idx === 15) return '- button "提交审核单" [ref=e16]';
      return `- StaticText "普通说明行_${idx + 1}"`;
    });
    const fullSnapshot = sampleLines.join('\n');

    const grepped = pageActions.filterSnapshotLines(fullSnapshot, { grep: '退款', context: 3 });
    assert.equal(grepped.partial, true);
    assert.equal(grepped.matched_count, 1);
    const greppedLines = grepped.snapshot.split('\n');
    assert.equal(greppedLines.length, 7);
    assert.match(greppedLines[0] ?? '', /普通说明行_6/);
    assert.match(greppedLines[3] ?? '', /售后退款中心/);
    assert.match(greppedLines[6] ?? '', /普通说明行_12/);

    const paged = pageActions.filterSnapshotLines(grepped.snapshot, { offset: 2, limit: 3 });
    assert.equal(paged.offset, 2);
    assert.equal(paged.limit, 3);
    assert.equal(paged.has_more, true);
    assert.equal(paged.next_offset, 5);
    assert.equal(paged.snapshot.split('\n').length, 3);

    const mockPageState = {
      page: {
        url: () => 'https://shop.test/refunds',
        locator: () => ({ waitFor: ({ state }: { state: string }) => assert.equal(state, 'attached'), ariaSnapshot: async () => fullSnapshot }),
      },
    } as unknown as Parameters<typeof pageActions.perform>[0];
    const perfOut = (await pageActions.perform(mockPageState, {
      args: ['snapshot', '--grep', '退款', '--context', '3', '--offset', '1', '--limit', '4'],
    })) as { partial?: boolean; snapshot: string };
    assert.equal(perfOut.partial, true);
    assert.equal(perfOut.snapshot.split('\n').length, 4);

    const tokens = jevExplore.extractGoalTokens('去退款审核');
    assert.ok(tokens.bigrams.includes('退款'));
    assert.ok(tokens.bigrams.includes('审核'));

    const noisyMenuLines = Array.from({ length: 125 }, (_, i) => `- link "常规导航菜单_${i + 1}" [ref=e${i + 1}]`);
    noisyMenuLines.push('- menuitem "退款管理工作台" [ref=e201]');
    noisyMenuLines.push('- tab "财务审核看板" [ref=e202]');
    const crowdedPage = noisyMenuLines.join('\n');

    let clickedRefs: Array<string | undefined> = [];
    let arrived = false;
    await withMockJevServer((_payload, criteria) => (arrived ? 'DONE' : (Object.hasOwn(criteria, 'a0') ? 'a0' : 'DONE')), async (cfg) => {
      const res = await jevExplore.explore({
        goal: '去退款审核',
        cfg,
        exec: (cmd: string[]) => {
          if (cmd[0] === 'snapshot') {
            return {
              ok: true,
              data: {
                origin: 'https://shop.test/admin',
                snapshot: arrived ? '- heading "退款审核详情" [ref=e300]' : crowdedPage,
              },
            };
          }
          if (cmd[0] === 'click') {
            clickedRefs = [...clickedRefs, cmd[1]];
            arrived = true;
            return { ok: true, data: {} };
          }
          return { ok: true, data: {} };
        },
      });
      assert.equal(res.status, 'done');
      assert.ok(clickedRefs[0] === '@e201' || clickedRefs[0] === '@e202');
    });
  });

  void test('T06: dynamic order table preserves all 3 same-name "查看详情" @eN buttons and accurately hits SO002 / 李四', async () => {
    const snapshotText = buildOrderTableSnapshot();
    const parsed = jevExplore.parseSnapshot(snapshotText);
    const detailButtons = parsed.clickable.filter((item) => item.name === '查看详情');

    assert.equal(detailButtons.length, 3);
    assert.deepEqual(detailButtons.map((item) => item.ref), ['e11', 'e22', 'e33']);
    assert.match(detailButtons[0]?.ctx ?? '', /SO001.*张三/);
    assert.match(detailButtons[1]?.ctx ?? '', /SO002.*李四/);
    assert.match(detailButtons[2]?.ctx ?? '', /SO003.*王五/);

    const ranked = jevExplore.rankCandidates(parsed.clickable, '查看 SO002 李四 的订单详情', new Set<string>());
    assert.equal(ranked[0]?.ref, 'e22');

    const clicks: Array<string | undefined> = [];
    let openedDetail = false;
    await withMockJevServer(() => (openedDetail ? 'DONE' : 'a0'), async (cfg) => {
      const outcome = await jevExplore.explore({
        goal: '查看 SO002 李四 的订单详情',
        cfg,
        exec: (cmd: string[]) => {
          if (cmd[0] === 'snapshot') {
            return {
              ok: true,
              data: {
                origin: 'https://shop.test/orders',
                snapshot: openedDetail ? '- heading "订单 SO002 李四 详情" [ref=e90]' : snapshotText,
              },
            };
          }
          if (cmd[0] === 'click') {
            clicks.push(cmd[1]);
            openedDetail = true;
          }
          return { ok: true, data: {} };
        },
      });
      assert.equal(outcome.status, 'done');
      assert.deepEqual(clicks, ['@e22']);
    });
  });

  void test('T07: partial --grep snapshot preserves full-page draft.refs and DOM role/name drift triggers stale_ref guard', async () => {
    await withTempWorkspace((root: string) => {
      const session = 'dsh-t07-guard';
      browserDraft.updateRefs(
        session,
        {
          url: 'https://shop.test/orders',
          full: true,
          snapshot: [
            '- button "新建订单" [ref=e1]',
            '- textbox "客户搜索" [ref=e2]',
            '- button "查看详情" [ref=e10]',
          ].join('\n'),
          refs: {
            e1: { role: 'button', name: '新建订单' },
            e2: { role: 'textbox', name: '客户搜索' },
            e10: { role: 'button', name: '查看详情' },
          },
        },
        ['snapshot'],
        { root },
      );

      // Partial --grep snapshot must NOT wipe full-page refs e1, e2, e10
      browserDraft.updateRefs(
        session,
        {
          url: 'https://shop.test/orders',
          partial: true,
          full: false,
          snapshot: '- button "发起退款" [ref=e25]',
          refs: {
            e25: { role: 'button', name: '发起退款' },
          },
        },
        ['snapshot', '--grep', '退款'],
        { root },
      );

      const afterPartial = browserDraft.readDraft(session, { root });
      assert.equal(afterPartial.refs.e1?.name, '新建订单');
      assert.equal(afterPartial.refs.e2?.name, '客户搜索');
      assert.equal(afterPartial.refs.e10?.name, '查看详情');
      assert.equal(afterPartial.refs.e25?.name, '发起退款');
      assert.equal(browserDraft.validateActionRef(session, '@e1', { root }).ok, true);
      assert.equal(browserDraft.validateActionRef(session, '@e25', { root }).ok, true);

      // Silent DOM update / modal popup mutates @e10 from "查看详情" into consequential "确认删除"
      browserDraft.updateRefs(
        session,
        {
          url: 'https://shop.test/orders',
          full: true,
          refs: {
            e1: { role: 'button', name: '新建订单' },
            e10: { role: 'button', name: '确认删除' },
          },
        },
        ['snapshot'],
        { silent: true, root },
      );

      assert.throws(
        () => browserDraft.validateActionRef(session, '@e10', { root }),
        (err: unknown) => {
          const rec = err as { code?: string; details?: { reason?: string } };
          return rec?.code === 'stale_ref' && rec?.details?.reason === 'target_drifted';
        },
      );
      assert.throws(
        () => browserDraft.recordRawStep(session, ['click', '@e10'], { mode: 'explore', root }),
        (err: unknown) => (err as { code?: string })?.code === 'stale_ref',
      );
    });
  });

  void test('T10: 10 concurrent agents sharing hostSessionId + projectId isolate browser sessions, drafts, checkpoints, account leases, and case IDs', async () => {
    await withTempWorkspace(async (root: string) => {
      const projectId = 'proj-multi';
      const sharedHost = 'shared-host';
      const accountIds = seedMultiAgentProject(root, projectId);
      const service = new HostService({ origin: 'http://127.0.0.1:65530', workspace: root });

      const agents = Array.from({ length: 10 }, (_, idx) => ({
        id: `agent-${String(idx + 1).padStart(2, '0')}`,
        session: { id: sharedHost },
      }));

      // 1. Distinct default browser session names & scope keys
      const browserSessions = agents.map((ag) => service.buildBrowserRequest(ag, { args: ['snapshot'] }).body.session);
      assert.equal(new Set(browserSessions).size, 10);

      // 2. Isolated drafts: clearing agent-01's draft never deletes remaining 9 agents' drafts
      for (const [idx, ag] of agents.entries()) {
        const sess = browserSessions[idx]!;
        browserDraft.recordRawStep(sess, ['open', `https://shop.test/orders?tab=${idx + 1}`], {
          hostSessionId: sharedHost,
          agentId: ag.id,
          projectId,
          mode: 'explore',
          root,
        });
        browserDraft.recordRawStep(sess, ['click', `testid=order-tab-${idx + 1}`], {
          hostSessionId: sharedHost,
          agentId: ag.id,
          projectId,
          mode: 'execute',
          designHash: 'test-frozen-design',
          scenarioId: 'S-TEST',
          root,
        });
      }
      browserDraft.clearProjectDrafts(projectId, { agentId: 'agent-01', root });
      assert.equal(browserDraft.readDraft(browserSessions[0]!, { root }).steps.length, 0);
      for (let i = 1; i < 10; i += 1) {
        const otherDraft = browserDraft.readDraft(browserSessions[i]!, { root });
        assert.equal(otherDraft.steps.length, 1, `agent-${i + 1} draft must remain intact`);
        assert.equal(otherDraft.agent_id, agents[i]?.id);
      }

      // 3. Isolated compaction checkpoints across 10 concurrent agents
      await Promise.all(agents.map((ag, idx) => {
        const { hostSessionId: hId, agentId: aId } = agentIdentity(ag);
        const scopeKey = agentScopeKey(hId, aId);
        return service.saveCompactionCheckpoint(scopeKey, {
          project_id: projectId,
          agent_id: aId,
          task_id: `task-ag-${idx + 1}`,
          phase: 'EXECUTING',
          design_version: 1,
          design_hash: 'hash-multi-v1',
          active_case_id: `TC-AG-${String(idx + 1).padStart(2, '0')}`,
        });
      }));
      const loadedCheckpoints = await Promise.all(agents.map((ag) => {
        const { hostSessionId: hId, agentId: aId } = agentIdentity(ag);
        return service.getCompactionCheckpoint(agentScopeKey(hId, aId));
      }));
      for (let i = 0; i < 10; i += 1) {
        assert.equal(loadedCheckpoints[i]?.active_case_id, `TC-AG-${String(i + 1).padStart(2, '0')}`);
        assert.equal(loadedCheckpoints[i]?.agent_id, agents[i]?.id);
      }

      // 4. Exclusive 10-account pool lease allocation with zero conflict
      const leases = await Promise.all(agents.map((ag) => (
        Promise.resolve().then(() => platformAccounts.acquireAccountLease(projectId, ag.id, { accountIds, root } as unknown as Parameters<typeof platformAccounts.acquireAccountLease>[2]))
      )));
      assert.ok(leases.every((item) => item.leased === true));
      const leasedAccountIds = leases.map((item) => item.account_id);
      assert.equal(new Set(leasedAccountIds).size, 10);
      const overflow = platformAccounts.acquireAccountLease(projectId, 'agent-11', { accountIds, root } as unknown as Parameters<typeof platformAccounts.acquireAccountLease>[2]);
      assert.equal(overflow.leased, false);
      assert.equal(overflow.reason, 'no_free_account');

      // 5. Concurrent case submissions with zero ID collision
      const submissions = await Promise.all(agents.map((ag, idx) => (
        caseSubmission.submit(
          projectId,
          {
            kind: 'api',
            no_login: true,
            module: '订单中心',
            title: `并发智能体订单查询_${ag.id}`,
            feature_id: 'F01',
            scenario_id: `F01-S${idx + 1}`,
            method: 'GET',
            path: `/api/orders/${idx + 1}`,
            assertions: { status: 200 },
            steps: [`1. ${ag.id} 调用订单查询接口`],
            expected: ['1. 返回 HTTP 200'],
          },
          { deferVerify: true, root },
        )
      )));
      const allocatedCaseIds = submissions.map((res) => res.case_id);
      assert.equal(allocatedCaseIds.length, 10);
      assert.equal(new Set(allocatedCaseIds).size, 10);
    });
  });

  void test('T15 & T16: intranet offline mode makes zero external network calls and supports both legacy and modern DSH hosts', async () => {
    await withTempWorkspace(async (root: string) => {
      projects.createProject('内网离线兼容项目', 'https://intranet.test', '办公', 'proj-offline', root);
      const srv = await startTestServer(root);
      const observedUrls: string[] = [];
      const guardedFetch = (input: string | URL | Request, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(rawUrl);
        observedUrls.push(parsed.hostname);
        assert.equal(parsed.hostname, '127.0.0.1', `forbidden outbound request to ${rawUrl}`);
        return fetch(input, init);
      };

      try {
        const service = new HostService(
          { origin: srv.baseUrl, workspace: root },
          { fetch: guardedFetch },
        );

        // Legacy DSH host: no agent.id, no requestContext, no tokenMeter, no surface
        const legacyAgent = { session: { id: 'legacy-dsh-host' } };
        const legacyCtx = { on: (_ev: string, cb: unknown) => cb } as unknown as Parameters<typeof contextBudget>[1];
        const legacyBudget = contextBudget(legacyAgent as unknown as Parameters<typeof contextBudget>[0], legacyCtx);
        assert.equal(legacyBudget.nominalTier, '128k');
        assert.equal(legacyBudget.page, 3600);

        const legacyTools = toolDefinitions(service as unknown as Parameters<typeof toolDefinitions>[0], legacyCtx);
        const legacyRead = legacyTools.find((t) => t.name === 'autoskill_read');
        const legacyTask = legacyTools.find((t) => t.name === 'autoskill_task');
        assert.ok(legacyRead && legacyTask);
        const readOut = (await legacyRead.execute({ resource: 'context' }, { agent: legacyAgent })) as { request_state?: string };
        assert.equal(readOut.request_state, 'completed');
        const statusOut = (await legacyTask.execute(
          { operation: 'coverage.status', request_id: 'leg-cov-1', payload: { project_id: 'proj-offline' } },
          { agent: legacyAgent },
        )) as { request_state?: string };
        assert.equal(statusOut.request_state, 'completed');
        const renderedBlocks = legacyTask.output.render(
          { operation: 'coverage.status', request_id: 'leg-cov-1', payload: { project_id: 'proj-offline' } },
          statusOut,
        ) as Array<{ text?: string }>;
        const renderedLegacy = renderedBlocks[0]?.text ?? '';
        assert.equal((parseRenderedJsonBody(renderedLegacy) as { request_state?: string }).request_state, 'completed');

        // Modern DSH host: complete agent.id, requestContext, tokenMeter, surface & eventAt
        const modernAgent = {
          id: 'agent-modern-01',
          session: {
            id: 'modern-dsh-host',
            requestContext: () => ({ contextWindow: 1_000_000 }),
            surface: { nodes: [] },
            eventAt: (n: unknown) => n,
          },
        };
        const modernCtx = {
          on: (_ev: string, cb: unknown) => cb,
          get: (name: string) => (name === 'tokenMeter' ? { measure: () => ({ totalTokens: 80_000 }) } : undefined),
        };
        const modernBudget = contextBudget(modernAgent, modernCtx);
        assert.equal(modernBudget.nominalTier, '1m');
        assert.equal(modernBudget.page, 14400);

        const modernTools = toolDefinitions(service as unknown as Parameters<typeof toolDefinitions>[0], modernCtx);
        const modernTask = modernTools.find((t) => t.name === 'autoskill_task');
        assert.ok(modernTask);
        const modernOut = (await modernTask.execute(
          { operation: 'coverage.gaps', request_id: 'mod-gap-1', payload: { project_id: 'proj-offline' } },
          { agent: modernAgent },
        )) as { request_state?: string };
        assert.equal(modernOut.request_state, 'completed');

        const preStep = attachContext(modernCtx, service as unknown as Parameters<typeof attachContext>[1]) as (
          ctx: { agent: unknown; turn: number; signal: AbortSignal },
          next: () => Promise<{ kind: string; messages: unknown[] }>,
        ) => Promise<{ kind: string }>;
        const stepDecision = await preStep(
          { agent: modernAgent, turn: 1, signal: new AbortController().signal },
          async () => ({ kind: 'accept', messages: [] }),
        );
        assert.equal(stepDecision.kind, 'accept');

        // Offline Jev disabled fallback makes zero network requests
        const offlineJev = await jevExplore.explore({
          goal: '进入订单列表',
          cfg: null,
          exec: async () => ({ ok: true, data: { snapshot: '' } }),
        });
        assert.equal(offlineJev.status, 'disabled');
        assert.ok(observedUrls.length > 0 && observedUrls.every((host) => host === '127.0.0.1'));
      } finally {
        await srv.close();
      }
    });
  });

  void test('EGM Audit Regressions: empty-array filter, strict_revision 409, cyclic fitJsonObject, :: hostSessionId, cross-project lease & agent unverified_writes isolation', async () => {
    // 1. Cyclic object + BigInt + Symbol + maxChars=0 in fitJsonObject / boundJson
    const cyclic: Record<string, unknown> = { ok: true, count: 42n, ignored: Symbol('x'), fn: () => undefined };
    cyclic.self = cyclic;
    const fittedCyclic = JSON.parse(fitJsonObject(cyclic, 400));
    assert.equal(fittedCyclic.ok, true);
    assert.equal(fittedCyclic.count, '42');
    assert.equal(fittedCyclic.self, '[Circular]');
    assert.equal(boundJson(undefined, 0).includes('[已按上下文预算截断'), true);
    assert.equal(JSON.parse(fitJsonObject(123n, 120)), '123');

    await withTempWorkspace(async (root: string) => {
      seedMultiAgentProject(root, 'proj-audit-a');
      projects.createProject('无账号隔离项目', 'https://isolated.test', '办公', 'proj-audit-empty', root);

      // 2. Cross-project account lease isolation: project without accounts must NOT leak proj-audit-a accounts
      const isolatedLease = platformAccounts.acquireAccountLease('proj-audit-empty', 'agent-01', { root });
      assert.equal(isolatedLease.leased, false);
      assert.equal(isolatedLease.total_accounts, 0);

      // 3. hostSessionId containing "::" must round-trip cleanly across agentScopeKey & compaction checkpoints
      const colonAgent = { id: 'agent-02', session: { id: 'tenant::host::session-9' } };
      const { hostSessionId: hId, agentId: aId } = agentIdentity(colonAgent);
      const colonScope = agentScopeKey(hId, aId);
      const localSvc = new HostService({ origin: 'http://127.0.0.1:65530', workspace: root });
      await localSvc.saveCompactionCheckpoint(colonScope, {
        project_id: 'proj-audit-a',
        agent_id: aId,
        phase: 'EXECUTING',
        active_case_id: 'TC-COLON-01',
      });
      const loadedColon = await localSvc.getCompactionCheckpoint(colonScope);
      assert.ok(loadedColon);
      assert.equal(loadedColon.active_case_id, 'TC-COLON-01');
      assert.equal(loadedColon.agent_id, 'agent-02');

      // 4. Empty-array filter (feature_ids: []), strict_revision HTTP 409, and per-agent unverified_writes isolation
      const srv = await startTestServer(root);
      try {
        const emptyFilterRes = await fetch(`${srv.baseUrl}/api/projects/proj-audit-a/coverage/gaps`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-autoskill-host': 'dsh' },
          body: JSON.stringify({ feature_ids: [] }),
        });
        assert.equal(emptyFilterRes.status, 200);
        const emptyFilterBody = (await emptyFilterRes.json()) as {
          gaps: { items: unknown[] };
          page: { returned: number };
        };
        assert.equal(emptyFilterBody.gaps.items.length, 0);
        assert.equal(emptyFilterBody.page.returned, 0);

        const page1Res = await fetch(`${srv.baseUrl}/api/projects/proj-audit-a/coverage/gaps?limit=2`, {
          headers: { 'x-autoskill-host': 'dsh' },
        });
        const page1 = (await page1Res.json()) as { page: { next_cursor: string } };
        assert.ok(page1.page.next_cursor);

        // Mutate design to change gap revision, then verify strict_revision=true returns HTTP 409 cursor_expired
        testingMod.freezeDesignPlan('proj-audit-a', {
          features: [{ id: 'F01', feature_id: 'F01', name: '并发订单接口', module: '订单中心' }],
          scenarios: [{ scenario_id: 'F01-S99', feature_id: 'F01', title: '新增严格游标校验场景', type: '异常', expected: '409' }],
        }, { taskId: 'default', session: 'default', root });
        const expiredRes = await fetch(
          `${srv.baseUrl}/api/projects/proj-audit-a/coverage/gaps?limit=2&strict_revision=true&cursor=${encodeURIComponent(page1.page.next_cursor)}`,
          { headers: { 'x-autoskill-host': 'dsh' } },
        );
        assert.equal(expiredRes.status, 409);
        const expiredBody = (await expiredRes.json()) as { code?: string };
        assert.equal(expiredBody.code, 'cursor_expired');

        // Per-agent unverified_writes isolation on /api/host/context
        browserDraft.recordRawStep('sess-ag-01', ['click', 'testid=write-btn'], {
          hostSessionId: 'shared-ctx-host',
          agentId: 'agent-01',
          projectId: 'proj-audit-a',
          mode: 'execute',
          designHash: 'test-frozen-design',
          scenarioId: 'S-TEST',
          root,
        });
        const ctxAg1 = (await (await fetch(
          `${srv.baseUrl}/api/host/context?host=dsh&host_session_id=shared-ctx-host`,
          { headers: { 'x-autoskill-agent-id': 'agent-01' } },
        )).json()) as { summary?: { unverified_writes?: number } };
        const ctxAg2 = (await (await fetch(
          `${srv.baseUrl}/api/host/context?host=dsh&host_session_id=shared-ctx-host`,
          { headers: { 'x-autoskill-agent-id': 'agent-02' } },
        )).json()) as { summary?: { unverified_writes?: number } };
        assert.ok((ctxAg1.summary?.unverified_writes ?? 0) >= 1);
        assert.equal(ctxAg2.summary?.unverified_writes ?? 0, 0);
      } finally {
        await srv.close();
      }
    });
  });
});
