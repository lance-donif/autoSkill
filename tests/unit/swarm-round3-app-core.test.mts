import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import * as bridge from '../../skills/autoskill/app/autoskill/bridge.mts';
import * as browserDraft from '../../skills/autoskill/app/autoskill/browser-draft.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as candidatePublicationCore from '../../skills/autoskill/app/autoskill/candidate-publication-core.mts';
import { isPositiveLoginFlow } from '../../skills/autoskill/app/autoskill/case-key.mts';
import * as caseSubmissionRuntime from '../../skills/autoskill/app/autoskill/case-submission-runtime.mts';
import * as dataStore from '../../skills/autoskill/app/autoskill/data-store.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as deletion from '../../skills/autoskill/app/autoskill/deletion.mts';
import * as dynamicWorkflow from '../../skills/autoskill/app/autoskill/dynamic-workflow.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as executionRequests from '../../skills/autoskill/app/autoskill/execution-requests.mts';
import * as failureArchive from '../../skills/autoskill/app/autoskill/failure-archive.mts';
import * as loadReport from '../../skills/autoskill/app/autoskill/load-report.mts';
import * as loadTesting from '../../skills/autoskill/app/autoskill/load-testing.mts';
import { tryLock } from '../../skills/autoskill/app/autoskill/native-locks.mts';
import { localPath, withWorkspace } from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import { appendDesignPlan, freezeDesignPlan } from '../../skills/autoskill/app/autoskill/testing/lifecycle.mts';
import { openZip } from '../../skills/autoskill/app/autoskill/zip.mts';
import { startHttpServer } from '../support/http-harness.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

function removeTree(target: string): void {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of readdirSync(target)) {
      removeTree(join(target, entry));
    }
    rmdirSync(target);
  } else {
    unlinkSync(target);
  }
}

function makeApiCase(id: string, title: string, path: string, extra: Record<string, unknown> = {}): candidatePublicationCore.CaseLike {
  const c = builder.api_case(
    id,
    title,
    'GET',
    path,
    { status: 200, body_contains: ['ok'] },
    {
      module: 'core',
      priority: 'P1',
      risk: 'read',
      test_case_document: {
        description: title,
        preconditions: 'test ready',
        steps: [`call ${path}`],
        expected: ['returns 200 ok'],
        priority: 'P1',
      },
    } as unknown as Parameters<typeof builder.api_case>[5],
  ) as Record<string, unknown>;
  const baseExt = (c.extensions && typeof c.extensions === 'object' ? c.extensions : {}) as Record<string, unknown>;
  const extraExt = (extra.extensions && typeof extra.extensions === 'object' ? extra.extensions : {}) as Record<string, unknown>;
  return {
    ...c,
    ...extra,
    id,
    extensions: {
      ...baseExt,
      oracle: { source: 'requirement' },
      functional_design: { state: 'mapped' },
      design_binding: { verified: true },
      ...extraExt,
    },
  };
}

function insertRunRow(
  root: string,
  {
    id,
    projectId,
    status = 'Pass',
    cancel = 0,
    claimToken = '',
    createdAt = '2026-01-01T00:00:00.000Z',
    trigger = 'manual',
    reason = '',
  }: {
    id: string;
    projectId: string;
    status?: string;
    cancel?: number;
    claimToken?: string;
    createdAt?: string;
    trigger?: string;
    reason?: string;
  },
): void {
  database.init(root);
  database.withConnection((conn) => {
    conn.prepare(
      `INSERT INTO runs (id, project_id, engine, trigger, status, cancel, claim_token, case_ids, created_at, reason)
       VALUES (?, ?, 'playwright', ?, ?, ?, ?, '[]', ?, ?)`,
    ).run(id, projectId, trigger, status, cancel, claimToken, createdAt, reason);
  }, { root });
}

describe('Swarm Round 3 app-core regressions', () => {
  it('deletion locks exec-<runId>.lock, guards active cases, and refuses uncancelled active runs', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('del-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      projects.saveCases(pid, [makeApiCase('API-001', 'health', '/api/health') as unknown as Parameters<typeof projects.saveCases>[1][number]], { root });
      insertRunRow(root, { id: 'run-live', projectId: pid, status: 'Running' });
      insertRunRow(root, { id: 'run-queued', projectId: pid, status: 'Queued' });
      insertRunRow(root, { id: 'run-queued-cancelled', projectId: pid, status: 'Queued', cancel: 1, createdAt: '2026-05-31T23:00:00.000Z' });
      insertRunRow(root, { id: 'run-old-done', projectId: pid, status: 'Pass', createdAt: '2020-01-01T00:00:00.000Z' });
      insertRunRow(root, { id: 'run-old-running', projectId: pid, status: 'Running', createdAt: '2020-01-02T00:00:00.000Z' });

      const locksDir = join(localPath(root), 'locks');
      mkdirSync(locksDir, { recursive: true });
      const release = tryLock(join(locksDir, 'exec-run-live.lock'), true);
      assert.ok(release, 'expected exec-run-live.lock to be acquired');
      try {
        assert.throws(() => deletion.executionGuard('run-live', () => 'ok', { root }), /run-live.*执行中/);
        assert.equal(deletion.executionGuard('run-other', () => 'ok', { root }), 'ok');
        assert.throws(() => deletion.deleteCases(pid, ['API-001'], { root }), /run-live.*执行中/);
        assert.throws(() => deletion.deleteRuns(pid, ['run-live'], { root }), /run-live.*执行中/);
      } finally {
        release();
      }

      assert.throws(() => deletion.deleteRuns(pid, ['run-live'], { root }), /Running.*先取消/);
      assert.throws(() => deletion.deleteRuns(pid, ['run-queued'], { root }), /Queued.*先取消/);

      const cleaned = deletion.cleanup(pid, { keepRuns: 0, maxAgeDays: 1, root, nowMs: Date.parse('2026-06-01T00:00:00.000Z') });
      assert.deepEqual(cleaned.deleted_runs, ['run-old-done']);

      const deletedCancelled = deletion.deleteRuns(pid, ['run-queued-cancelled'], { root });
      assert.deepEqual(deletedCancelled.deleted, ['run-queued-cancelled']);
    });
  });

  it('failure-archive scrubs Bearer/Basic tokens and replaces longest secrets first', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('sec-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      projects.setAuth(pid, { password: 'mock-supersecretpassword' }, root);
      projects.setConfig(pid, {
        environments: [
          {
            name: 'default',
            variables: {
              API_TOKEN_SHORT: 'tok123',
              API_TOKEN_LONG: 'tok123EXTENDED',
            },
          },
        ],
      }, root);
      const runId = 'run-secret';
      insertRunRow(root, {
        id: runId,
        projectId: pid,
        status: 'Fail',
        reason: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig | Authorization: Basic dXNlcjpwYXNz | saw Bearer standalone.jwt.token here | saw Basic Zm9vOmJhcg== here | value=tok123EXTENDED',
      });
      const evDir = join(localPath(root), 'runs', runId);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, 'trace.txt'), 'Authorization: Bearer abc.def.ghi\nBearer extra.jwt.sig\ntok123EXTENDED\n', 'utf8');

      const pack = failureArchive.buildZip(runId, null, { root });
      const zip = openZip(pack.path);
      try {
        const runJson = zip.read('run.json').toString('utf8');
        const traceTxt = zip.read('evidence/trace.txt').toString('utf8');
        for (const leaked of [
          'eyJhbGciOiJIUzI1NiJ9.payload.sig',
          'dXNlcjpwYXNz',
          'standalone.jwt.token',
          'Zm9vOmJhcg==',
          'abc.def.ghi',
          'extra.jwt.sig',
          'EXTENDED',
        ]) {
          assert.equal(runJson.includes(leaked), false, `run.json leaked ${leaked}`);
          assert.equal(traceTxt.includes(leaked), false, `trace.txt leaked ${leaked}`);
        }
        assert.match(runJson, /Authorization: \*\*\* \| Authorization: \*\*\* \| saw Bearer \*\*\* here \| saw Basic \*\*\* here \| value=\*\*\*/);
      } finally {
        zip.close();
      }
    });
  });

  it('case-submission-runtime checks extensions.case_key and filters lifecycle === active under lock', async () => {
    await withTempWorkspace(async (root) => {
      const proj = projects.create('dup-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      appendDesignPlan(
        pid,
        {
          scenarios: [{ id: 'F-1.EQ.1', feature_id: 'F-1', title: 'new orders', kind: 'equivalence' }],
          cases: [{
            case_id: 'TC-ORD-1',
            feature_id: 'F-1',
            scenario_id: 'F-1.EQ.1',
            module: 'orders',
            title: 'new orders',
            preconditions: 'ready',
            steps: ['GET /api/orders'],
            expected: ['200 ok'],
          }],
        },
        { taskId: 'task-dup', root },
      );
      freezeDesignPlan(pid, { require_inventory: false }, { taskId: 'task-dup', root });
      const archivedCase = makeApiCase('API-ARCH', 'archived list', '/api/orders', { lifecycle: 'archived' });
      projects.saveCases(pid, [archivedCase as unknown as Parameters<typeof projects.saveCases>[1][number]], { root });

      const activeConflict = makeApiCase('API-ACT', 'active orders', '/api/orders-v2', {
        extensions: {
          case_key: 'api:get:/api/orders-conflict',
          oracle: { source: 'requirement' },
          functional_design: { state: 'mapped' },
          design_binding: { verified: true },
        },
      });
      let injected = false;
      await assert.rejects(
        () => caseSubmissionRuntime.submit(
          pid,
          {
            kind: 'api',
            no_login: true,
            title: 'new orders',
            method: 'GET',
            path: '/api/orders',
            assertions: { status: 200, body_contains: ['ok'] },
            case_key: 'api:get:/api/orders-conflict',
            task_id: 'task-dup',
            oracle: { source: 'requirement' },
            functional_design: { state: 'mapped' },
            design_binding: { verified: true },
          },
          {
            root,
            taskSessionId: 'task-dup',
            deferVerify: true,
            planMod: {
              show() {
                if (!injected) {
                  injected = true;
                  projects.saveCases(pid, [activeConflict as unknown as Parameters<typeof projects.saveCases>[1][number]], { root });
                }
                return null;
              },
            },
          },
        ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal((err as Error & { code?: string }).code, 'DUPLICATE_CASE_KEY');
          return true;
        },
      );
      assert.equal(injected, true);
    });
  });

  it('mergePending rewrites login depends_on on earlier business cases across transitive login replacements', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('merge-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      const login1 = makeApiCase('LOGIN-1', 'login 1', '/api/login1');
      const biz = makeApiCase('BIZ-1', 'biz', '/api/biz', { depends_on: ['LOGIN-1'], extensions: { depends_on: ['LOGIN-1'] } });
      const login2 = makeApiCase('LOGIN-2', 'login 2', '/api/login2');
      const login3 = makeApiCase('LOGIN-3', 'login 3', '/api/login3');

      candidatePublicationCore.stage(pid, [login1, biz], { api_case: 'LOGIN-1' }, { kind: 't1', id: '1' }, { root });
      candidatePublicationCore.stage(pid, [login2], { api_case: 'LOGIN-2' }, { kind: 't2', id: '2' }, { root });
      candidatePublicationCore.stage(pid, [login3], { api_case: 'LOGIN-3' }, { kind: 't3', id: '3' }, { root });

      const merged = candidatePublicationCore.mergePending(pid, { root });
      assert.ok(merged);
      const mergedBiz = merged.cases.find((c) => c.id === 'BIZ-1');
      assert.ok(mergedBiz);
      assert.deepEqual(mergedBiz.depends_on, ['LOGIN-3']);
      assert.deepEqual((mergedBiz.extensions as Record<string, unknown>).depends_on, ['LOGIN-3']);
    });
  });

  it('linkSuperseded locks under project lock and does not overwrite an existing superseded_by', async () => {
    await withTempWorkspace((root) => {
      const proj = projects.create('sup-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      const t1 = candidatePublicationCore.stage(pid, [makeApiCase('API-1', 'one', '/api/one')], {}, { kind: 's', id: '1' }, { root });
      candidatePublicationCore.linkSuperseded(t1.id, 'cand-first', { root });
      candidatePublicationCore.linkSuperseded(t1.id, 'cand-second', { root });
      assert.equal(candidatePublicationCore.read(t1.id, root).superseded_by, 'cand-first');
    });
  });

  it('promoteRetestedCandidates enforces full qualification, expectedHashes, and string stability_ratio', async () => {
    const server = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    try {
      await withTempWorkspace(async (root) => {
        const proj = projects.create('retest-proj', server.url, '', null, root);
        const pid = String(proj.id);
        const goodCase = makeApiCase('API-GOOD', 'good retest', '/api/good', {
          extensions: {
            recording_result: { status: 'Fail', reason: 'defect' },
            oracle: { source: 'spec' },
            functional_design: { state: 'mapped' },
            design_binding: { verified: true },
          },
        });
        const obsCase = makeApiCase('API-OBS', 'obs retest', '/api/obs', {
          extensions: {
            recording_result: { status: 'Fail', reason: 'defect' },
            oracle: { source: 'observation' },
            functional_design: { state: 'unmapped' },
            design_binding: { verified: false },
          },
        });
        candidatePublicationCore.stage(pid, [goodCase, obsCase], {}, { kind: 'defect', id: 'd1' }, { root });

        const candidates = candidatePublicationCore.retestableDefectCandidates(pid, { root });
        assert.deepEqual(candidates.map((c) => c.id), ['API-GOOD', 'API-OBS']);

        const prepared = await withWorkspace(root, () => runner.prepare(pid, null, 'playwright', {
          trigger: 'manual',
          candidateCases: candidates,
        }));
        await withWorkspace(root, () => runner.enqueue(prepared));
        await withWorkspace(root, () => runner.execute(prepared.id));

        // Corrupt oracle/design case already excluded; check good case promoted with formatted stability_ratio.
        const activeAfter = projects.cases(pid, { activeOnly: true, root });
        assert.deepEqual(activeAfter.map((c) => c.id), ['API-GOOD']);
        const stab = candidatePublicationCore.getCaseStability(pid, 'API-GOOD', { root });
        assert.equal(stab?.stability_ratio, '1/1 = 100%');

        // Verify Cancelled run never promotes even when caller passes stale status: 'Pass'.
        const cancelCase = makeApiCase('API-CAN', 'cancel retest', '/api/can', {
          extensions: {
            recording_result: { status: 'Fail', reason: 'defect' },
            oracle: { source: 'spec' },
            functional_design: { state: 'mapped' },
            design_binding: { verified: true },
          },
        });
        candidatePublicationCore.stage(pid, [cancelCase], {}, { kind: 'defect', id: 'd2' }, { root });
        insertRunRow(root, { id: 'run-cancelled', projectId: pid, status: 'Cancelled', trigger: 'manual' });
        const cancelledRes = candidatePublicationCore.promoteRetestedCandidates(
          { id: 'run-cancelled', project_id: pid, status: 'Pass', trigger: 'manual' },
          { root },
        );
        assert.deepEqual(cancelledRes.promoted_ids, []);

        // Verify malformed row.detail does not throw in promoteRetestedCandidates.
        insertRunRow(root, { id: 'run-bad-detail', projectId: pid, status: 'Pass', trigger: 'manual' });
        database.withConnection((conn) => {
          conn.prepare(
            "INSERT INTO results (run_id, project_id, case_id, case_title, kind, engine, status, detail, prerequisite, started_at) VALUES (?, ?, ?, ?, 'api', 'playwright', 'Pass', '{bad', 0, '2026-01-01T00:00:00.000Z')",
          ).run('run-bad-detail', pid, 'API-CAN', 'cancel retest');
        }, { root });
        const badRes = candidatePublicationCore.promoteRetestedCandidates(
          { id: 'run-bad-detail', project_id: pid, status: 'Pass', trigger: 'manual' },
          { root },
        );
        assert.deepEqual(badRes.promoted_ids, []);
      });
    } finally {
      await server.close();
    }
  });

  it('execution-requests guards orphan cleanup deletes when a worker already claimed the run', async () => {
    await withTempWorkspace(async (root) => {
      const proj = projects.create('execreq-proj', 'http://127.0.0.1:3000', '', null, root);
      const pid = String(proj.id);
      database.init(root);
      const reqPayload = { family: 'replay', project_id: pid, trigger: 'manual', engine: 'playwright' };
      const reqHash = executionInputs.contentHash(reqPayload);

      // Simulate idempotency race where another request won receipt creation AND worker already claimed run-raced.
      const racedRunner = {
        async prepare() {
          return { id: 'run-raced' };
        },
        enqueue(prepared: { id: string }) {
          insertRunRow(root, { id: prepared.id, projectId: pid, status: 'Running', claimToken: 'worker-tok' });
          database.withConnection((conn) => {
            conn.prepare(
              `INSERT INTO execution_requests (id, scope, idempotency_key, payload_hash, payload, run_id, created_at)
               VALUES ('er-winner', 'scope-a', 'key-1', ?, ?, 'run-winner', '2026-01-01T00:00:00.000Z')`,
            ).run(reqHash, JSON.stringify(reqPayload));
          }, { root });
        },
      };
      // Insert winner run so view() resolves it.
      insertRunRow(root, { id: 'run-winner', projectId: pid, status: 'Queued' });

      await assert.rejects(
        () => executionRequests.start('scope-a', 'key-1', reqPayload, { runner: racedRunner, root }),
        /idempotency|已用于不同/i,
      );
      // Verify raced run row was NOT deleted, instead marked cancel=1, delete_requested=1.
      const racedRow = database.one('SELECT id, status, cancel, delete_requested FROM runs WHERE id = ?', ['run-raced'], root) as Record<string, unknown> | null;
      assert.ok(racedRow);
      assert.equal(Number(racedRow.cancel), 1);
      assert.equal(Number(racedRow.delete_requested), 1);
    });
  });

  it('dynamic-workflow isolates AbortSignal per parallel task via AsyncLocalStorage', async () => {
    const signalsSeen: Record<string, { atStart: AbortSignal | null; afterWait: AbortSignal | null }> = {};
    let signalAfterParallel: AbortSignal | null = null;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });

    await dynamicWorkflow.runWorkflow('sig-test', async ({ parallel, agent }) => {
      await parallel([1, 2], async (item, _idx, sig) => {
        const key = String(item);
        const startRec = { atStart: null as AbortSignal | null, afterWait: null as AbortSignal | null };
        const runWorker = agent({
          role: `w${key}`,
          runner: async ({ signal }) => {
            startRec.atStart = signal;
            if (item === 1) {
              startRec.afterWait = signal;
            } else {
              await secondGate;
              startRec.afterWait = signal;
            }
            assert.equal(signal, sig);
            return { ok: true };
          },
        }) as dynamicWorkflow.AgentHandle;
        await runWorker(`run ${key}`);
        signalsSeen[key] = startRec;
        if (item === 1) releaseSecond();
      });
      const afterWorker = agent({
        role: 'after',
        runner: async ({ signal }) => {
          signalAfterParallel = signal;
          return { ok: true };
        },
      }) as dynamicWorkflow.AgentHandle;
      await afterWorker('after parallel');
    });

    assert.ok(signalsSeen['1']?.atStart);
    assert.equal(signalsSeen['1']?.atStart, signalsSeen['2']?.atStart);
    assert.equal(signalsSeen['2']?.afterWait, signalsSeen['2']?.atStart);
    assert.equal(signalAfterParallel, null);

    // Also verify failing parallel() does NOT leak its aborted signal to later sequential agent().
    let postFailSignal: AbortSignal | null = null;
    await dynamicWorkflow.runWorkflow('sig-abort-test', async ({ parallel, agent }) => {
      await assert.rejects(() => parallel([1, 2], async (item) => {
        const failWorker = agent({
          role: `f${item}`,
          runner: async () => {
            if (item === 1) throw new Error('boom');
            return { ok: true };
          },
        }) as dynamicWorkflow.AgentHandle;
        await failWorker(`fail ${item}`);
      }), /boom/);
      const survivor = agent({
        role: 'survivor',
        runner: async ({ signal }) => {
          postFailSignal = signal;
          return { ok: true };
        },
      }) as dynamicWorkflow.AgentHandle;
      await survivor('recover');
    });
    assert.equal(postFailSignal, null);
  });

  it('browser-draft captures prevUrl before overwriting start_url, locks clearDraft, and cleans failed saveDraft tmp', async () => {
    await withTempWorkspace((root) => {
      const session = 'sess-origin-test';
      const draftPath = join(root, '.local', 'browser-drafts', `${session}.json`);
      mkdirSync(join(root, '.local', 'browser-drafts'), { recursive: true });
      writeFileSync(draftPath, JSON.stringify({
        schema: 2,
        session,
        start_url: 'http://origin-a.test/items',
        last_url: '',
        steps: [],
        path: { case_id: 'PATH-1', route: '/items' },
        entry: { route: '/items', actions: [{ action: 'click', locators: [{ by: 'text', value: 'open' }] }] },
      }), 'utf8');

      browserDraft.recordRawStep(session, ['open', 'http://origin-b.test/other'], { root });
      const afterSwitch = browserDraft.readDraft(session, { root });
      assert.equal(afterSwitch.start_url, 'http://origin-b.test/other');
      assert.equal(afterSwitch.path, null);
      assert.equal(afterSwitch.entry, null);

      browserDraft.clearDraft(session, { root });
      assert.equal(existsSync(draftPath), false);

      // Force renameSync failure by creating a directory at draftPath; verify no .tmp files remain.
      mkdirSync(draftPath, { recursive: true });
      browserDraft.updateSnapshot(session, { url: 'http://origin-c.test/', refs: { e1: { role: 'button', name: 'Go' } }, root });
      const leftovers = readdirSync(join(root, '.local', 'browser-drafts')).filter((name) => name.endsWith('.tmp'));
      assert.deepEqual(leftovers, []);
    });
  });

  it('case-key rejects display-only login-form assertions while keeping real login flows true', () => {
    assert.equal(isPositiveLoginFlow({
      kind: 'ui',
      title: '登录页表单展示',
      start_url: 'http://127.0.0.1:3000/login',
      actions: [{ action: 'click', target: '登录表单' }],
      assertions: [{ assertion: 'visible', target: '登录表单' }],
    }), false);
    assert.equal(isPositiveLoginFlow({
      kind: 'ui',
      title: '登录页标题展示',
      start_url: 'http://127.0.0.1:3000/login',
      actions: [{ action: 'click', target: 'body' }],
      assertions: [{ assertion: 'title', expected: '欢迎来到登录页' }],
    }), false);
    assert.equal(isPositiveLoginFlow({
      kind: 'ui',
      title: '登录页空断言',
      start_url: 'http://127.0.0.1:3000/login',
      actions: [{ action: 'click', target: 'body' }],
      assertions: [{ assertion: 'visible', expected: '' }],
    }), false);
    assert.equal(isPositiveLoginFlow({
      kind: 'ui',
      title: '用户登录成功',
      start_url: 'http://127.0.0.1:3000/login',
      actions: [{ action: 'click', target: '登录' }],
      assertions: [{ assertion: 'visible', target: '退出登录' }],
    }), true);
  });

  it('load-testing and load-report handle 150k samples without stack overflow', () => {
    const count = 150_000;
    const samples = Array.from({ length: count }, (_, i) => ({
      label: 'GET /ping',
      kind: 'api',
      start_ms: i,
      elapsed_ms: 10,
      success: true,
    }));
    const metrics = loadTesting.metricsSync(
      { id: 'r1', project_id: 'p1', total: count, passed: count, failed: 0, not_run: 0 },
      { results: [], samples },
    );
    assert.equal(metrics.request_count, count);
    assert.equal(metrics.elapsed_seconds, (count + 9) / 1000);

    const attempts = Array.from({ length: count }, (_, i) => ({ id: `a-${i}`, kind: 'case' }));
    const report = loadReport.projectSync(
      { id: 'r-load' },
      [
        {
          case_id: 'C1',
          prerequisite: false,
          state: { evidence: 'valid' },
          detail: { attempts },
        },
      ],
      {
        selected: ['C1'],
        cases: { C1: { id: 'C1', kind: 'api' } },
        load: { driver: 'node24', mode: 'performance' },
      },
      {
        taskStateMod: {
          attemptRecord: (ref: { id: string }) => {
            const idx = Number(ref.id.slice(2));
            return {
              status: 'Pass',
              duration_ms: 10,
              target_started: true,
              request: { method: 'GET', url: 'http://127.0.0.1/ping' },
              response: { status: 200 },
              assertions: [{ passed: true }],
              load_sample: { start_ms: idx, elapsed_ms: 10 },
            };
          },
          caseOutcome: () => 'pass',
        },
      },
    );
    assert.equal(report.samples.length, count);
    assert.equal(report.granularity_ms, 1000);
  });

  it('bridge.execute unlinks temp I/O files when spawn throws synchronously', async () => {
    await withTempWorkspace(async (root) => {
      const res = await bridge.execute(['cases', 'bad\0id']);
      assert.equal(res.exit, 2);
      assert.match(res.stdout, /启动后台命令失败/);
      const ioDir = join(localPath(root), 'bridge-io');
      const leftovers = existsSync(ioDir) ? readdirSync(ioDir) : [];
      assert.deepEqual(leftovers, []);
    });
  });

  it('data-store exportData and importData clean up non-ASCII temp trees', () => {
    const base = mkdtempSync(join(tmpdir(), 'autoskill-中文-'));
    try {
      const srcRoot = join(base, '源目录');
      const dstRoot = join(base, '目标目录');
      const archivePath = join(base, '导出包.zip');
      dataStore.ensureInitialized(srcRoot);
      const exported = dataStore.exportData(archivePath, srcRoot);
      assert.equal(exported.status, 'exported');
      const afterExport = readdirSync(base).filter((n) => n.startsWith('.autoskill-data-export-'));
      assert.deepEqual(afterExport, []);

      const imported = dataStore.importData(srcRoot, dstRoot);
      assert.equal(imported.status, 'imported');
      const afterImport = readdirSync(base).filter((n) => n.startsWith('.autoskill-data-import-'));
      assert.deepEqual(afterImport, []);
    } finally {
      removeTree(base);
    }
  });
});
