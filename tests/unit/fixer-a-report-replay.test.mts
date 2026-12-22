// Regression, property-based, and stateful model tests for Fixer A patches:
// 1. task-report-data.mts: self-healed locator_healed evidence stays Pass; unrecorded tampering stays stale_evidence.
// 2. app-routes-cases.mts: failing draft assertions block submit (even with body.plan) unless bug/deviation is declared.
// 3. replay/action-contract.mts: non-mutating actions (frame_exit/frame_enter/wait_*/ai_*) preserve tracker.lastMutation.
// 4. recorder/session-locators.mts: frameLocators matches literal relative iframe src first without breaking absolute src.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import { databasePath, init, withConnection } from '../../skills/autoskill/app/autoskill/database.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as actionContract from '../../skills/autoskill/app/autoskill/replay/action-contract.mts';
import * as taskReportData from '../../skills/autoskill/app/autoskill/task-report-data.mts';

interface FakeRoute {
  method: string;
  path: string;
  handler: (ctx: { request: unknown; body?: Record<string, unknown> }) => unknown;
}

function makeFakeApp() {
  const routes: FakeRoute[] = [];
  const register = (method: string) => (path: string, _opts: unknown, handler: FakeRoute['handler']) => {
    routes.push({ method, path, handler });
  };
  return {
    routes,
    delete: register('DELETE'),
    post: register('POST'),
    get: register('GET'),
    put: register('PUT'),
  };
}

interface LocatorItem {
  by: string;
  value: string;
}

interface ActionStep {
  action?: string;
  assertion?: string;
  locators?: LocatorItem[];
  destination?: LocatorItem[];
  [key: string]: unknown;
}

interface TestDriverState {
  visible: Map<string, boolean>;
  inFrame: boolean;
  netSeq: number;
  url: string;
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeMockContractDriver(state: TestDriverState) {
  const keyOf = (loc: { by?: string; value?: unknown }): string => `${state.inFrame ? 'frame' : 'top'}:${loc.by}:${String(loc.value ?? '')}`;
  return {
    url: () => state.url,
    count: async (loc: { by?: string; value?: unknown }) => (state.visible.get(keyOf(loc)) ? 1 : 0),
    read: async (loc: { by?: string; value?: unknown }, prop: string) => {
      const vis = Boolean(state.visible.get(keyOf(loc)));
      if (prop === 'visible') return vis;
      if (prop === 'enabled') return vis;
      if (prop === 'text') return vis ? String(loc.value ?? '') : '';
      return null;
    },
    reload: async () => undefined,
    networkCursor: () => state.netSeq,
    responsesSince: () => [],
    inFlightCount: () => 0,
  };
}

function setupSelfHealedFixture(root: string, options: {
  caseObj: Record<string, unknown>;
  activeCaseObj: Record<string, unknown>;
  healingActions: Array<Record<string, unknown>>;
  tamperDetail?: boolean;
  explicitStale?: boolean;
  mutateBaseUrl?: boolean;
  depCase?: { original: Record<string, unknown>; active: Record<string, unknown> };
}) {
  const projectId = 'proj-heal-test';
  init(root);
  projects.createProject('Heal Test', 'https://example.test', '', projectId, root);
  const cfg = projects.config(projectId, root);
  projects.setConfig(projectId, { ...cfg, base_url: 'https://example.test' }, root);

  const casesToSeed = [options.caseObj] as Parameters<typeof projects.saveCases>[1];
  if (options.depCase) casesToSeed.push(options.depCase.original as Parameters<typeof projects.saveCases>[1][number]);
  projects.saveCases(projectId, casesToSeed, { root });

  const chosen = [String(options.caseObj.id)];
  const prevWs = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = root;
  let frozenRef: { input_manifest: string; input_hash: string };
  let manifest: ReturnType<typeof executionInputs.freeze>[1];
  try {
    [frozenRef, manifest] = executionInputs.freeze(projectId, chosen, 'playwright', { root });
  } finally {
    if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWs;
    }
  }
  const runId = 'run-heal-001';
  const caseId = String(options.caseObj.id);
  const frozenCaseHash = manifest.case_hashes[caseId];
  const scopeHash = manifest.scope_hashes[caseId];
  assert.ok(typeof frozenCaseHash === 'string', `missing frozen case hash for ${caseId}`);
  assert.ok(typeof scopeHash === 'string', `missing scope hash for ${caseId}`);
  const runDir = join(root, '.local', 'runs', runId, 'attempts');
  mkdirSync(runDir, { recursive: true });

  const startedAt = '2026-12-20T05:00:00.000Z';
  const finishedAt = '2026-12-20T05:00:02.000Z';
  const outcome = {
    status: 'Pass',
    business_status: 'Pass',
    execution_status: 'pass',
    target_started: true,
    execution_only_pass: false,
    performance_status: 'none',
    assertions: [{ name: 'ok', passed: true, expected: 'ok', actual: 'ok', oracle: { source: 'explicit' } }],
    performance_assertions: [],
    steps: null,
    request: null,
    response: null,
  };
  const receiptId = 'attempt-heal-1';
  const receipt = {
    id: receiptId,
    run_id: runId,
    case_id: caseId,
    kind: 'case',
    state: 'completed',
    input_hash: frozenRef.input_hash,
    case_content_hash: frozenCaseHash,
    case_scope_hash: scopeHash,
    started_at: startedAt,
    finished_at: finishedAt,
    outcome,
    artifacts: [],
  };
  const receiptFile = join(runDir, `${receiptId}.json`);
  writeFileSync(receiptFile, executionInputs.canonical(receipt));
  const receiptSha = executionInputs.contentHash(receipt);
  const relReceipt = `.local/runs/${runId}/attempts/${receiptId}.json`;
  const relManifest = frozenRef.input_manifest.slice(root.length + 1).replaceAll('\\', '/');

  const detail = {
    business_status: 'Pass',
    business_verified: true,
    execution_status: 'pass',
    target_started: true,
    execution_only_pass: false,
    performance_status: 'none',
    assertions: outcome.assertions,
    performance_assertions: [],
    steps: null,
    request: null,
    response: null,
    ...(options.explicitStale ? { stale_evidence: true } : {}),
    case_scope_hash: scopeHash,
    healing_actions: options.tamperDetail
      ? [...options.healingActions, { kind: 'injected' }]
      : options.healingActions,
    attempts: [{
      id: receiptId,
      kind: 'case',
      path: relReceipt,
      sha256: receiptSha,
      status: 'Pass',
      business_status: 'Pass',
    }],
  };

  if (options.tamperDetail) {
    // Also alter the receipt outcome hash mismatch to simulate tampered evidence.
    writeFileSync(receiptFile, JSON.stringify({ ...receipt, tampered: true }), 'utf8');
  }

  withConnection((conn) => {
    conn.prepare(
      `INSERT INTO runs (id, project_id, status, family, engine, trigger, case_ids, input_hash, input_manifest, created_at, finished_at)
       VALUES (?, ?, 'Pass', 'replay', 'playwright', 'manual', ?, ?, ?, ?, ?)`,
    ).run(runId, projectId, JSON.stringify(chosen), frozenRef.input_hash, relManifest, startedAt, finishedAt);
    conn.prepare(
      `INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, category, reason, detail, prerequisite, case_revision, case_content_hash, input_hash, started_at)
       VALUES (?, ?, ?, ?, 'ui', 'playwright', 'Pass', '', '', ?, 0, 1, ?, ?, ?)`,
    ).run(runId, projectId, caseId, String(options.caseObj.title ?? caseId), JSON.stringify(detail), frozenCaseHash, frozenRef.input_hash, startedAt);
  }, { root });

  if (options.mutateBaseUrl) {
    projects.setConfig(projectId, { ...cfg, base_url: 'https://changed.example.test' }, root);
  }
  const seededCases = projects.cases(projectId, { activeOnly: false, root });
  const seededOrig = seededCases.find((c) => c.id === caseId) as Record<string, unknown>;
  const seededExt = (seededOrig?.extensions && typeof seededOrig.extensions === 'object' ? seededOrig.extensions : {}) as Record<string, unknown>;
  const activeExt = (options.activeCaseObj.extensions && typeof options.activeCaseObj.extensions === 'object' ? options.activeCaseObj.extensions : {}) as Record<string, unknown>;
  const activeWithInternalId = {
    ...options.activeCaseObj,
    extensions: { ...seededExt, ...activeExt },
  };
  const activeToSave = [activeWithInternalId] as Parameters<typeof projects.saveCases>[1];
  if (options.depCase) activeToSave.push(options.depCase.active as Parameters<typeof projects.saveCases>[1][number]);
  projects.saveCases(projectId, activeToSave, {
    root,
    expectedHashes: Object.fromEntries(
      seededCases.map((c) => [String(c.id), executionInputs.contentHash(c)]),
    ),
  });

  const savedResult = {
    run_id: runId,
    case_id: caseId,
    status: 'Pass',
    category: '',
    reason: '',
    detail,
    case_content_hash: frozenCaseHash,
    input_hash: frozenRef.input_hash,
    ...(options.explicitStale ? { stale_evidence: true } : {}),
  };
  const activeSaved = projects.cases(projectId, { activeOnly: false, root }).find((c) => c.id === caseId);
  return { projectId, savedResult, activeSaved: activeSaved ?? options.activeCaseObj, dbFile: databasePath(root) };
}

function makeIframeCase(id: string, locators: LocatorItem[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    schema_version: '1.1.0',
    kind: 'ui',
    lifecycle: 'active',
    revision: 1,
    requirement_ids: [],
    title: 'iframe case',
    module: 'iframes',
    priority: 'P1',
    preconditions: 'open page',
    steps: ['1. enter iframe', '2. assert text'],
    test_data: '',
    expected: 'ok',
    source: 'recorded',
    risk: 'read',
    tags: [],
    extensions: {
      automation: {
        start_url: '/selenium/web/iframes.html',
        actions: [
          { action: 'goto', url: '/selenium/web/iframes.html' },
          { action: 'frame_enter', frame_url: 'https://example.test/selenium/web/formPage.html', locators },
        ],
        assertions: [
          { assertion: 'contains', locators: [{ by: 'css', value: 'body' }], expected: 'ok', oracle: { source: 'explicit' } },
        ],
      },
      ...(extra.extensions && typeof extra.extensions === 'object' ? extra.extensions : {}),
    },
    ...(extra.depends_on ? { depends_on: extra.depends_on } : {}),
  };
}

void describe('Fixer A regressions: self-healed evidence, failed draft gate, non-mutating contract tracker, relative iframe src', () => {
  void it('1. accepts cryptographically verified locator_healed promotion and rejects every unrecorded tamper', () => {
    const origLocs: LocatorItem[] = [
      { by: 'css', value: 'iframe[src*="/selenium/web/formPage.html"]' },
      { by: 'xpath', value: "//iframe[@id='iframe1']" },
    ];
    const healedLocs: LocatorItem[] = [origLocs[1]!, origLocs[0]!];
    const healAction = [{
      kind: 'locator_healed',
      scope: 'action',
      step_index: 1,
      selected_index: 1,
      failed_primary: origLocs[0],
      promoted_locator: origLocs[1],
      description: 'switched to xpath',
    }];

    const cases: Array<{
      name: string;
      active: Record<string, unknown>;
      heals: Array<Record<string, unknown>>;
      tamperDetail?: boolean;
      explicitStale?: boolean;
      mutateBaseUrl?: boolean;
      expectPass: boolean;
    }> = [
      {
        name: 'exact self-healed swap passes as verified Pass',
        active: makeIframeCase('TC-UI-018', healedLocs),
        heals: healAction,
        expectPass: true,
      },
      {
        name: 'unrecorded locator swap without healing_actions stays stale NotRun',
        active: makeIframeCase('TC-UI-018', healedLocs),
        heals: [],
        expectPass: false,
      },
      {
        name: 'self-heal plus altered title stays stale NotRun',
        active: { ...makeIframeCase('TC-UI-018', healedLocs), title: 'tampered title' },
        heals: healAction,
        expectPass: false,
      },
      {
        name: 'self-heal plus altered base_url stays stale NotRun',
        active: makeIframeCase('TC-UI-018', healedLocs),
        heals: healAction,
        mutateBaseUrl: true,
        expectPass: false,
      },
      {
        name: 'tampered receipt fails cryptographic evidence check',
        active: makeIframeCase('TC-UI-018', healedLocs),
        heals: healAction,
        tamperDetail: true,
        expectPass: false,
      },
      {
        name: 'explicit stale_evidence flag is never bypassed',
        active: makeIframeCase('TC-UI-018', healedLocs),
        heals: healAction,
        explicitStale: true,
        expectPass: false,
      },
    ];

    for (const tc of cases) {
      const root = mkdtempSync(join(tmpdir(), 'as-fixer-a-heal-'));
      try {
        const orig = makeIframeCase('TC-UI-018', origLocs);
        const fx = setupSelfHealedFixture(root, {
          caseObj: orig,
          activeCaseObj: tc.active,
          healingActions: tc.heals,
          tamperDetail: tc.tamperDetail,
          explicitStale: tc.explicitStale,
          mutateBaseUrl: tc.mutateBaseUrl,
        });
        const prevTestWs = process.env.AUTOSKILL_WORKSPACE;
        process.env.AUTOSKILL_WORKSPACE = root;
        let item: taskReportData.ReportCaseItem;
        try {
          item = taskReportData.currentCaseItem(
            fx.projectId,
            fx.activeSaved as taskReportData.CaseDefinition,
            fx.savedResult,
            { root },
          );
        } finally {
          if (prevTestWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
          else {
            process.env.AUTOSKILL_WORKSPACE = prevTestWs;
          }
        }
        const conclusion = taskReportData.caseConclusionStatus(item);
        const hasHeal = tc.expectPass;
        if (hasHeal) {
          assert.equal(item.stale_evidence, false, `${tc.name} (note=${item.note}, run_id=${item.run_id})`);
          assert.equal(item.evidence_valid, true, tc.name);
          assert.equal(conclusion, 'Pass', tc.name);
        } else {
          assert.equal(item.stale_evidence, true, tc.name);
          assert.notEqual(conclusion, 'Pass', tc.name);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  void it('1b. property-based soundness across seeded locator permutations and single-field mutations', () => {
    const rng = makeRng(20261220);
    const root = mkdtempSync(join(tmpdir(), 'as-fixer-a-pbt-'));
    try {
      for (let trial = 0; trial < 8; trial += 1) {
        const len = 2 + Math.floor(rng() * 4);
        const locs: LocatorItem[] = Array.from({ length: len }, (_, i) => ({
          by: i % 2 === 0 ? 'css' : 'xpath',
          value: i % 2 === 0 ? `iframe.f${trial}_${i}` : `//iframe[@id='f${trial}_${i}']`,
        }));
        const winIdx = 1 + Math.floor(rng() * (len - 1));
        const winner = locs[winIdx]!;
        const healedOrder = [winner, ...locs.filter((_, idx) => idx !== winIdx)];
        const tamper = trial % 2 === 1;
        const orig = makeIframeCase(`TC-PBT-${trial}`, locs);
        const active = makeIframeCase(`TC-PBT-${trial}`, healedOrder);
        if (tamper) {
          const ext = active.extensions as { automation: { assertions: Array<{ expected: string }> } };
          ext.automation.assertions[0]!.expected = 'tampered';
        }
        const subRoot = mkdtempSync(join(root, `t${trial}-`));
        const fx = setupSelfHealedFixture(subRoot, {
          caseObj: orig,
          activeCaseObj: active,
          healingActions: [{
            kind: 'locator_healed',
            scope: 'action',
            step_index: 1,
            selected_index: winIdx,
            failed_primary: locs[0],
            promoted_locator: winner,
          }],
        });
        const prevTestWs = process.env.AUTOSKILL_WORKSPACE;
        process.env.AUTOSKILL_WORKSPACE = subRoot;
        let item: taskReportData.ReportCaseItem;
        try {
          item = taskReportData.currentCaseItem(
            fx.projectId,
            fx.activeSaved as taskReportData.CaseDefinition,
            fx.savedResult,
            { root: subRoot },
          );
        } finally {
          if (prevTestWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
          else {
            process.env.AUTOSKILL_WORKSPACE = prevTestWs;
          }
        }
        assert.equal(item.stale_evidence, tamper, `trial ${trial} tamper=${tamper}`);
        assert.equal(taskReportData.caseConclusionStatus(item), tamper ? 'NotRun' : 'Pass', `trial ${trial}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('2. blocks failing draft assertions (including body.plan) while allowing declared bug/deviation (REQ-05 / HTTP 405)', async () => {
    const appRoutes = await import('../../skills/autoskill/app/autoskill/server/app-routes-cases.mts');
    const browserDraft = await import('../../skills/autoskill/app/autoskill/browser-draft.mts');
    const appCommon = await import('../../skills/autoskill/app/autoskill/server/app-common.mts');
    const root = mkdtempSync(join(tmpdir(), 'as-fixer-a-submit-'));
    const prevWs = process.env.AUTOSKILL_WORKSPACE;
    process.env.AUTOSKILL_WORKSPACE = root;
    try {
      init(root);
      projects.createProject('Submit Gate', 'https://example.test', '', 'proj-submit-gate', root);
      const app = makeFakeApp();
      appRoutes.registerDeletionRoutes(app as unknown as Parameters<typeof appRoutes.registerDeletionRoutes>[0]);

      const postSubmit = async (body: Record<string, unknown>, session: string) => {
        const req = {
          headers: new Map<string, string>([
            ['x-autoskill-host', 'dsh'],
            ['x-autoskill-session', 'sess-gate'],
          ]),
        };
        const route = app.routes.find((r) => r.method === 'POST' && r.path === '/api/cases/submit');
        assert.ok(route, 'POST /api/cases/submit route must exist');
        return route.handler({ request: req, body: { project_id: 'proj-submit-gate', browser_session: session, ...body } });
      };
      // Register handler check via direct invocation of setExecuteCaseSubmitHandler target:
      void appCommon;

      const seedFailingDraft = (session: string) => {
        browserDraft.clearDraft(session, { root });
        const draftPath = join(root, '.local', 'browser-drafts', `${session}.json`);
        mkdirSync(join(root, '.local', 'browser-drafts'), { recursive: true });
        writeFileSync(draftPath, JSON.stringify({
          session,
          project_id: 'proj-submit-gate',
          host_session_id: 'sess-gate',
          task_session_id: 'sess-gate',
          start_url: 'https://example.test/tables.html',
          last_url: 'https://example.test/tables.html',
          steps: [
            {
              assertion: 'contains',
              locators: [{ by: 'css', value: 'table' }],
              expected: 'Hello',
              recording_result: { passed: true, actual: 'Hello' },
            },
            {
              assertion: 'contains',
              locators: [{ by: 'text', value: 'some text' }],
              expected: 'some text',
              recording_result: { passed: false, actual: '未找到元素' },
            },
          ],
          actions: [
            {
              assertion: 'contains',
              locators: [{ by: 'css', value: 'table' }],
              expected: 'Hello',
              recording_result: { passed: true, actual: 'Hello' },
            },
            {
              assertion: 'contains',
              locators: [{ by: 'text', value: 'some text' }],
              expected: 'some text',
              recording_result: { passed: false, actual: '未找到元素' },
            },
          ],
          step_count: 2,
          refs: {},
          context: [],
          active_frames: [],
          secrets: [],
          write_ops: 0,
        }), 'utf8');
      };

      const submitRejects = async (body: Record<string, unknown>, session: string, label: string) => {
        seedFailingDraft(session);
        await assert.rejects(
          () => postSubmit(body, session),
          /本条有断言未通过/,
          label,
        );
      };

      await submitRejects({ title: 'Tables fail', no_login: true, from_browser_draft: true }, 's-plain', 'plain failing draft rejected');
      await submitRejects({ title: 'Tables plan fail', plan: 'TC-TBL-001', no_login: true, from_browser_draft: true }, 's-plan', 'body.plan must NOT bypass failed draft');

      // Now verify legitimate declarations pass the recordedFailure gate (they may fail later inside caseSubmission, never with 本条有断言未通过).
      const passesRecordedFailureGate = async (body: Record<string, unknown>, session: string, label: string) => {
        seedFailingDraft(session);
        try {
          await postSubmit(body, session);
        } catch (err) {
          assert.doesNotMatch(String(err), /本条有断言未通过/, label);
        }
      };

      await passesRecordedFailureGate(
        { title: 'HTTP 405 body bug', bug: 'HTTP 405 Not Allowed', no_login: true, from_browser_draft: true },
        's-body-bug',
        'body.bug allowed',
      );
      await passesRecordedFailureGate(
        { case: { title: 'HTTP 405 payload bug', bug: 'HTTP 405 Not Allowed', no_login: true }, from_browser_draft: true },
        's-payload-bug',
        'payload.bug allowed',
      );
      await passesRecordedFailureGate(
        { title: 'REQ-05 deviation', deviation: true, req_id: 'REQ-05', req_expected: 'show #error-msg', observed_actual: 'alert shown', no_login: true, from_browser_draft: true },
        's-dev',
        'REQ-05 deviation allowed',
      );
      await passesRecordedFailureGate(
        { case: { title: 'REQ-05 ext deviation', no_login: true, extensions: { requirement_deviation: { flagged: true } } }, from_browser_draft: true },
        's-ext-dev',
        'extensions.requirement_deviation.flagged allowed',
      );

      // Superseded failure followed by passing assert passes the gate cleanly.
      browserDraft.clearDraft('s-fixed', { root });
      writeFileSync(join(root, '.local', 'browser-drafts', 's-fixed.json'), JSON.stringify({
        session: 's-fixed',
        project_id: 'proj-submit-gate',
        host_session_id: 'sess-gate',
        task_session_id: 'sess-gate',
        start_url: 'https://example.test/tables.html',
        last_url: 'https://example.test/tables.html',
        steps: [
          {
            assertion: 'contains',
            locators: [{ by: 'css', value: 'table' }],
            expected: 'Hello',
            recording_result: { passed: true, actual: 'Hello' },
          },
        ],
        actions: [
          {
            assertion: 'contains',
            locators: [{ by: 'css', value: 'table' }],
            expected: 'Hello',
            recording_result: { passed: true, actual: 'Hello' },
          },
        ],
        step_count: 1,
        refs: {},
        context: [],
        active_frames: [],
        secrets: [],
        write_ops: 0,
      }), 'utf8');
      try {
        await postSubmit({ title: 'Superseded ok', no_login: true, from_browser_draft: true }, 's-fixed');
      } catch (err) {
        assert.doesNotMatch(String(err), /本条有断言未通过/, 'superseded failing assert must pass gate');
      }
    } finally {
      if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
      else {
        process.env.AUTOSKILL_WORKSPACE = prevWs;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('3. preserves tracker.lastMutation across frame_exit/frame_enter/wait_* so deletingFrame disappears passes immediately', async () => {
    const state: TestDriverState = {
      visible: new Map([
        ['top:xpath://iframe[@id=\'iframe1\']', true],
        ['frame:xpath://input[@id=\'killIframe\']', true],
        ['top:css:#iframe1', true],
      ]),
      inFrame: false,
      netSeq: 1,
      url: 'https://example.test/deletingFrame.html',
    };
    const driver = makeMockContractDriver(state);
    const automation = {
      actions: [
        { action: 'frame_enter', locators: [{ by: 'xpath', value: "//iframe[@id='iframe1']" }] },
        { action: 'click', locators: [{ by: 'xpath', value: "//input[@id='killIframe']" }] },
        { action: 'frame_exit', to: 'top' },
        { assertion: 'disappears', locators: [{ by: 'css', value: '#iframe1' }], timeout_ms: 1500 },
      ],
    };
    const tracker = actionContract.createContractTracker(driver, automation);

    // 0: frame_enter
    const b0 = await actionContract.captureBeforeAction(driver, automation.actions[0] as ActionStep, tracker);
    state.inFrame = true;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[0] as ActionStep, 0, b0, tracker, 2, null, 0);
    assert.equal(tracker.mutationCount, 0, 'frame_enter must not increment mutationCount');

    // 1: click #killIframe (inside iframe) -> removes the containing iframe from the parent document
    const b1 = await actionContract.captureBeforeAction(driver, automation.actions[1] as ActionStep, tracker);
    for (const key of state.visible.keys()) {
      state.visible.set(key, false);
    }
    state.netSeq = 5;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[1] as ActionStep, 1, b1, tracker, 2, null, 0);
    assert.equal(tracker.mutationCount, 1);

    // 2: frame_exit (top) -> MUST NOT clobber lastMutation snapshots or networkSeq
    const b2 = await actionContract.captureBeforeAction(driver, automation.actions[2] as ActionStep, tracker);
    state.inFrame = false;
    state.netSeq = 9;
    await actionContract.verifyPostActionAndBuildEvidence(driver, automation.actions[2] as ActionStep, 2, b2, tracker, 2, null, 0);
    assert.equal(tracker.mutationCount, 1, 'frame_exit must not increment mutationCount');
    assert.equal(tracker.lastMutation.networkSeq, 1, 'frame_exit must preserve pre-click networkSeq');

    // 3: disappears #iframe1 -> PASS immediately (< 500ms)
    const res = await actionContract.evaluateStandaloneContractAssertion(driver, automation.actions[3] as ActionStep, tracker, 2, null);
    assert.ok(res, 'expected assertion result');
    assert.equal(res.passed, true, `expected disappears pass, got: ${String(res.actual)}`);
    assert.ok(res.elapsed_ms < 500, `expected fast pass, took ${res.elapsed_ms}ms`);

    // Stateful interleaving property check: random non-mutating ops never overwrite lastMutation.
    const rng = makeRng(42);
    const nonMutatingOps = ['frame_enter', 'frame_exit', 'wait_visible', 'wait_hidden', 'ai_begin', 'wait_ai_idle'];
    const savedSeq = tracker.lastMutation.networkSeq;
    const savedCount = tracker.mutationCount;
    for (let i = 0; i < 20; i += 1) {
      const op = nonMutatingOps[Math.floor(rng() * nonMutatingOps.length)]!;
      state.netSeq += 1;
      const snap = await actionContract.captureBeforeAction(driver, { action: op }, tracker);
      await actionContract.verifyPostActionAndBuildEvidence(driver, { action: op }, 10 + i, snap, tracker, 1, null, 0);
      assert.equal(tracker.lastMutation.networkSeq, savedSeq, `${op} must preserve networkSeq`);
      assert.equal(tracker.mutationCount, savedCount, `${op} must preserve mutationCount`);
    }

    // Negative invariant: element still visible after fake delete -> FAIL.
    const fakeState: TestDriverState = {
      visible: new Map([['top:css:#row', true]]),
      inFrame: false,
      netSeq: 0,
      url: 'https://example.test/list',
    };
    const fakeDriver = makeMockContractDriver(fakeState);
    const fakeAuto = { actions: [{ action: 'click', locators: [{ by: 'css', value: '#del' }] }, { assertion: 'disappears', locators: [{ by: 'css', value: '#row' }], timeout_ms: 250 }] };
    const fakeTracker = actionContract.createContractTracker(fakeDriver, fakeAuto);
    const fb = await actionContract.captureBeforeAction(fakeDriver, fakeAuto.actions[0]!, fakeTracker);
    await actionContract.verifyPostActionAndBuildEvidence(fakeDriver, fakeAuto.actions[0]!, 0, fb, fakeTracker, 1, null, 0);
    const fakeRes = await actionContract.evaluateStandaloneContractAssertion(fakeDriver, fakeAuto.actions[1]!, fakeTracker, 1, null);
    assert.equal(fakeRes?.passed, false, 'fake delete keeping element visible must fail');

    // Negative invariant: element never existed before or after click + frame_exit -> FAIL.
    const ghostState: TestDriverState = { visible: new Map(), inFrame: false, netSeq: 0, url: 'https://example.test/empty' };
    const ghostDriver = makeMockContractDriver(ghostState);
    const ghostAuto = { actions: [{ action: 'click', locators: [{ by: 'css', value: '#noop' }] }, { action: 'frame_exit' }, { assertion: 'disappears', locators: [{ by: 'css', value: '#ghost' }], timeout_ms: 250 }] };
    const ghostTracker = actionContract.createContractTracker(ghostDriver, ghostAuto);
    const gb = await actionContract.captureBeforeAction(ghostDriver, ghostAuto.actions[0]!, ghostTracker);
    await actionContract.verifyPostActionAndBuildEvidence(ghostDriver, ghostAuto.actions[0]!, 0, gb, ghostTracker, 1, null, 0);
    const gb2 = await actionContract.captureBeforeAction(ghostDriver, ghostAuto.actions[1]!, ghostTracker);
    await actionContract.verifyPostActionAndBuildEvidence(ghostDriver, ghostAuto.actions[1]!, 1, gb2, ghostTracker, 1, null, 0);
    const ghostRes = await actionContract.evaluateStandaloneContractAssertion(ghostDriver, ghostAuto.actions[2]!, ghostTracker, 1, null);
    assert.equal(ghostRes?.passed, false, 'element that never existed must fail disappears');
    assert.match(String(ghostRes?.actual), /从未出现/);
  });

  void it('4. session-locators frameLocators prefers literal relative src and retains absolute pathname fallback', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../skills/autoskill/app/autoskill/recorder/session-locators.mts', import.meta.url), 'utf8');
    const match = /const frameLocators = [\s\S]*?\n    \};/.exec(src);
    assert.ok(match, 'frameLocators definition must exist in session-locators.mts');
    const fn = new Function('location', `${match[0]}\nreturn frameLocators;`)({
      href: 'https://example.test/selenium/web/iframes.html',
    }) as (dom: { xpathLocators: () => LocatorItem[] }, frame: { getAttribute: (k: string) => string | null; ownerDocument: { URL: string } }) => LocatorItem[];

    const rel = fn(
      { xpathLocators: () => [{ by: 'xpath', value: "//iframe[@id='iframe1']" }] },
      { getAttribute: (k) => (k === 'src' ? 'formPage.html?tab=1#top' : null), ownerDocument: { URL: 'https://example.test/selenium/web/iframes.html' } },
    );
    assert.deepEqual(rel, [
      { by: 'css', value: 'iframe[src*="formPage.html"]' },
      { by: 'css', value: 'iframe[src*="/selenium/web/formPage.html"]' },
      { by: 'xpath', value: "//iframe[@id='iframe1']" },
    ]);

    const abs = fn(
      { xpathLocators: () => [{ by: 'xpath', value: "//iframe[@id='coupon-frame']" }] },
      { getAttribute: (k) => (k === 'src' ? '/admin/coupon/lists.html' : null), ownerDocument: { URL: 'https://example.test/admin/' } },
    );
    assert.deepEqual(abs, [
      { by: 'css', value: 'iframe[src*="/admin/coupon/lists.html"]' },
      { by: 'xpath', value: "//iframe[@id='coupon-frame']" },
    ]);
  });
});
