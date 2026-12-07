import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as caseDocument from '../skills/autoskill/app/autoskill/case-document.mjs';
import * as caseEditing from '../skills/autoskill/app/autoskill/case-editing.mjs';
import * as caseFolders from '../skills/autoskill/app/autoskill/case-folders.mjs';
import * as caseSubmission from '../skills/autoskill/app/autoskill/case-submission.mjs';
import * as contextService from '../skills/autoskill/app/autoskill/context-service.mjs';
import * as demo from '../skills/autoskill/app/autoskill/demo.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as executionRequests from '../skills/autoskill/app/autoskill/execution-requests.mjs';
import * as failureContext from '../skills/autoskill/app/autoskill/failure-context.mjs';
import * as hostBindings from '../skills/autoskill/app/autoskill/host-bindings.mjs';
import * as hostContext from '../skills/autoskill/app/autoskill/host-context.mjs';
import * as knowledge from '../skills/autoskill/app/autoskill/knowledge.mjs';
import * as paging from '../skills/autoskill/app/autoskill/paging.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as requestReceipts from '../skills/autoskill/app/autoskill/request-receipts.mjs';
import * as sessions from '../skills/autoskill/app/autoskill/sessions.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';

function withTempWorkspace(callback) {
  const root = mkdtempSync(join(tmpdir(), 'autoskill-cases-'));
  mkdirSync(paths.localPath(root), { recursive: true });
  return paths.withWorkspace(root, async () => {
    try {
      return await callback(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

function makeUiCase(id, title) {
  const c = builder.ui_case(id, title, {
    start_url: 'https://demo.example.com',
    actions: [{ action: 'click', by: 'css', locators: [{ by: 'css', value: '#submit' }] }],
    assertions: [{ assertion: 'url_contains', expected: '/done' }],
  });
  c.requirement_ids = ['REQ-001'];
  return c;
}

test('case-document, case-folders, and case-editing manage prose, folder hierarchy, and optimistic revision locking', async () => {
  await withTempWorkspace(() => {
    projects.createProject('文档与目录', 'https://demo.example.com', 'web', 'doc-demo');
    const c1 = makeUiCase('TC-UI-001', '提交表单');
    projects.saveCases('doc-demo', [c1], {
      requirementRecords: [{ id: 'REQ-001', module: '表单', title: '表单提交', source: 'prd.md' }],
    });

    const steps = caseDocument.functionalSteps(c1);
    assert.ok(Array.isArray(steps));
    const listed = caseFolders.listFolders('doc-demo');
    const created = caseFolders.create('doc-demo', '冒烟用例', { expectedRevision: listed.revision });
    const smokeFolder = created.folders.find((f) => f.name === '冒烟用例');
    assert.ok(smokeFolder);

    const moved = caseFolders.moveCases('doc-demo', ['TC-UI-001'], smokeFolder.id, { expectedRevision: created.revision });
    const selected = caseFolders.selection('doc-demo', smokeFolder.id);
    assert.deepEqual(selected.case_ids, ['TC-UI-001']);

    assert.throws(
      () => caseFolders.create('doc-demo', '冲突目录', { expectedRevision: listed.revision }),
      caseFolders.FolderConflictError,
    );
    assert.ok(moved.revision);

    const fetched = caseEditing.get('doc-demo', 'TC-UI-001');
    const draft = structuredClone(fetched.case);
    draft.extensions.automation.actions[0]._edit_id = fetched.editing.actions[0].id;
    draft.expected = '1. 业务预期已调整为显示成功提示';
    const saved = caseEditing.save('doc-demo', 'TC-UI-001', draft, fetched.content_revision);
    assert.equal(saved.changed, true);
    assert.equal(saved.case.revision, fetched.case.revision + 1);
    assert.equal(saved.case.extensions.functional_design?.state, 'unmapped');

    assert.throws(
      () => caseEditing.save('doc-demo', 'TC-UI-001', draft, fetched.content_revision),
      caseEditing.CaseEditConflictError,
    );
  });
});

test('execution-inputs enforces variable precedence, freezes inputs, and validates ReplayEvidence', async () => {
  await withTempWorkspace((root) => {
    projects.createProject('变量冻结', 'https://vars.example.com', 'api', 'vars-demo');
    const apiCase = builder.api_case('TC-API-001', '创建订单', 'POST', '/orders', {
      status: 201,
    }, {
      headers: { Authorization: 'Bearer {{TOKEN}}' },
      json: { sku: '{{SKU}}' },
    });
    apiCase.requirement_ids = ['REQ-001'];
    projects.saveCases('vars-demo', [apiCase], {
      requirementRecords: [{ id: 'REQ-001', module: '订单', title: '创建订单', source: 'prd.md' }],
    });

    const savedList = projects.cases('vars-demo');
    const _savedCases = Object.fromEntries(savedList.map((c) => [c.id, c]));
    assert.throws(
      () => executionInputs.capture('vars-demo', ['TC-API-001'], 'http', {
        candidateCases: savedList,
        strictVariables: true,
        root,
      }),
      executionInputs.MissingVariablesError,
    );

    const [frozenRef, captured] = executionInputs.freeze(
      'vars-demo',
      ['TC-API-001'],
      'http',
      {
        candidateCases: savedList,
        inputs: { TOKEN: 'mock_tok_explicit', SKU: 'sku_9' },
        strictVariables: true,
        root,
      },
    );
    assert.equal(captured.variables.TOKEN, 'mock_tok_explicit');
    assert.equal(captured.variables.SKU, 'sku_9');

    const loaded = executionInputs.load({
      id: 'run-test-1',
      project_id: 'vars-demo',
      case_ids: ['TC-API-001'],
      input_manifest: frozenRef.input_manifest,
      input_hash: frozenRef.input_hash,
      engine: 'http',
    }, { root });
    assert.equal(loaded.variables.TOKEN, 'mock_tok_explicit');

    const ev = new executionInputs.ReplayEvidence({
      id: 'run-test-1',
      project_id: 'vars-demo',
      case_ids: ['TC-API-001'],
      input_manifest: frozenRef.input_manifest,
      input_hash: frozenRef.input_hash,
    }, { root });
    assert.equal(ev.manifest.variables.SKU, 'sku_9');
  });
});

test('knowledge FTS5 trigram search, sessions origin mirroring, host bindings, and request receipts work cleanly', async () => {
  await withTempWorkspace(async (root) => {
    projects.createProject('上下文服务', 'https://ctx.example.com', 'web', 'ctx-demo');
    const c1 = makeUiCase('TC-UI-001', '上下文校验');
    projects.saveCases('ctx-demo', [c1], {
      requirementRecords: [{ id: 'REQ-001', module: '核心', title: '上下文', source: 'prd.md' }],
    });

    const kbFile = knowledge.filePath('ctx-demo', 'quirks.md');
    mkdirSync(join(kbFile, '..'), { recursive: true });
    writeFileSync(kbFile, '# 系统坑点\n\n- 表单提交时必须等待幂等令牌刷新\n', 'utf8');
    const hits = knowledge.search('ctx-demo', '幂等令牌');
    assert.equal(hits.matches.length, 1);
    assert.equal(hits.matches[0].path, 'quirks.md');

    const ctx = contextService.context('ctx-demo');
    assert.equal(ctx.project.id, 'ctx-demo');
    assert.equal(ctx.cases.some((c) => c.id === 'TC-UI-001'), true);

    const mirrored = sessions.cloneStateForOrigin(
      {
        cookies: [{ name: 'sid', value: 'abc', domain: 'old.example.com', path: '/', httpOnly: true, secure: true }],
        origins: [{ origin: 'https://old.example.com', localStorage: [{ name: 'theme', value: 'dark' }] }],
      },
      'http://127.0.0.1:8080/home',
    );
    assert.ok(mirrored.cookies.some((c) => c.domain === '127.0.0.1' && c.secure === false));
    assert.ok(mirrored.origins.some((o) => o.origin === 'http://127.0.0.1:8080'));

    database.withConnection((conn) => database.transaction(conn, () => {
      conn.exec(requestReceipts.SCHEMA);
      const prev = requestReceipts.request(conn, 'ctx-demo', 'req-key-1', 'run', { case_id: 'TC-UI-001' });
      assert.equal(prev, null);
      requestReceipts.receipt(conn, 'ctx-demo', 'req-key-1', { accepted: true });
      const replayRow = requestReceipts.request(conn, 'ctx-demo', 'req-key-1', 'run', { case_id: 'TC-UI-001' });
      assert.deepEqual(requestReceipts.replay(replayRow), { accepted: true });
    }), { root });

    const bound = hostBindings.upsert({
      host: 'vscode',
      host_session_id: 'sess-1',
      idempotency_key: 'bind-1',
      project_id: 'ctx-demo',
      task_session_id: 'ts-1',
      label: '上下文',
    }, root);
    assert.equal(bound.binding.host, 'vscode');
    hostBindings.select({
      host: 'vscode',
      host_session_id: 'sess-1',
      idempotency_key: 'sel-1',
      expected_revision: 0,
      binding_id: bound.binding.id,
    }, root);
    const hostInfo = await hostContext.read('vscode', 'sess-1', { root });
    assert.equal(hostInfo.status, 'bound');
  });
});

test('candidate-publication, case-submission, failure-context, and demo install work standalone', async () => {
  await withTempWorkspace(async (root) => {
    const installed = demo.install(demo.DEFAULT_URL, demo.PROJECT_ID, root);
    assert.ok(installed.project?.id || installed.id);

    projects.createProject('候选发布', 'https://pub.example.com', 'web', 'pub-demo');
    const candidate = makeUiCase('TC-UI-001', '候选录制用例');
    const staged = candidatePublication.stage('pub-demo', [candidate], {}, { source: 'record-1' }, { root });
    assert.ok(staged.id || staged.cases);

    const parsed = caseSubmission.parseTarget('testid=submit');
    assert.deepEqual(parsed, { by: 'testid', value: 'submit' });

    // Verify failure-context validates diagnosis dispositions and manifest contracts.
    database.storage(0, (conn) => database.transaction(conn, () => {
      conn.prepare(
        'INSERT INTO runs(id,project_id,engine,trigger,status,created_at) VALUES(?,?,?,?,?,?)',
      ).run('run-diag-1', 'pub-demo', 'playwright', 'manual', 'Fail', '2026-01-01T00:00:00Z');
    }));
    const manifest = failureContext.buildManifest('pub-demo', [{ run_id: 'run-diag-1', status: 'Fail' }], { root });
    const ctx = failureContext.workflowContext('pub-demo', manifest, root);
    assert.equal(ctx.manifest_hash, manifest.manifest_hash);
    assert.ok(failureContext.DISPOSITIONS.includes('incomplete'));
    const validated = failureContext.validateDiagnoses('pub-demo', manifest, {
      disposition: 'incomplete',
      reason: '需要补充失败断言上下文',
    }, root);
    assert.equal(validated.disposition, 'incomplete');
    assert.ok(paging.revision(candidate));

    // Verify publish skips candidates omitted from `after` without throwing on undefined.
    const pubOut = candidatePublication.publish('pub-demo', [candidate], ['run-diag-1'], {
      expectedHashes: {},
      orderedCandidates: [candidate],
      root,
    });
    assert.deepEqual(pubOut.published_ids, []);
    assert.ok(Object.hasOwn(pubOut.unpublished, candidate.id));
    assert.equal(pubOut.conflict, false);

    // Verify async queue and executionRequests.start honor runner.prepare / enqueue positional contract.
    const calls = [];
    const fakeRunner = {
      prepare(projectId, caseIds, engine, options) {
        calls.push({ kind: 'prepare', projectId, caseIds, engine, options });
        const [frozen] = executionInputs.freeze(projectId, caseIds, engine, {
          candidateCases: options.candidateCases ?? null,
          candidateAuth: options.candidateAuth ?? null,
          apiOnly: Boolean(options.apiOnly),
          inputs: options.inputs ?? null,
          root,
        });
        return {
          id: `run-mock-${calls.length}`,
          project_id: projectId,
          case_ids: caseIds,
          engine,
          status: 'Queued',
          trigger: options.trigger || 'manual',
          ...frozen,
          created_at: '2026-01-01T00:00:00Z',
        };
      },
      enqueue(run) {
        calls.push({ kind: 'enqueue', run });
        database.storage(0, (conn) => database.transaction(conn, () => {
          conn.prepare(
            'INSERT INTO runs(id,project_id,engine,trigger,status,created_at,input_hash) VALUES(?,?,?,?,?,?,?)',
          ).run(run.id, run.project_id, run.engine, run.trigger || 'manual', 'Queued', run.created_at, run.input_hash || 'h1');
        }), { root });
        return run;
      },
      designBindings() { return []; },
    };
    const queued = await candidatePublication.queue(staged.id, {
      runner: fakeRunner,
      start: false,
      root,
    });
    assert.equal(queued.run_ids.length, 1);
    assert.equal(calls.find((c) => c.kind === 'prepare').projectId, 'pub-demo');

    const startedReq = await executionRequests.start('api-scope', 'idem-key-1', {
      family: 'replay',
      project_id: 'pub-demo',
      case_ids: ['TC-UI-001'],
      candidate_cases: [candidate],
      engine: 'playwright',
      session_id: 'sess-req-1',
    }, { runner: fakeRunner, jobs: { ensureWorker: () => ({ status: 'ok', pid: 123 }) }, root });
    assert.equal(startedReq.state, 'accepted');
    const replayReq = await executionRequests.start('api-scope', 'idem-key-1', {
      family: 'replay',
      project_id: 'pub-demo',
      case_ids: ['TC-UI-001'],
      candidate_cases: [candidate],
      engine: 'playwright',
      session_id: 'sess-req-1',
    }, { runner: fakeRunner, jobs: { ensureWorker: () => ({ status: 'ok', pid: 123 }) }, root });
    assert.equal(replayReq.run.id, startedReq.run.id);
  });
});
