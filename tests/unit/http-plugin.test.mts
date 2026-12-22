import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as hostOps from '../../plugin/host-operations.mts';
import * as pluginIndex from '../../plugin/index.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import { missingFunctionalFields } from '../../skills/autoskill/app/autoskill/case-document.mts';
import * as demo from '../../skills/autoskill/app/autoskill/demo.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { DashboardApp } from '../../skills/autoskill/app/autoskill/server/http.mts';
import { REPO_ROOT, startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

void describe('HTTP static/parameterized routing, case folders, and DSH plugin contracts', () => {
  void it('dispatches staticRoutes in O(1), preserves 405 Method Not Allowed, and handles ETag state-revision', async () => {
    const mini = new DashboardApp();
    mini.get('/api/ping', () => ({ pong: true }));
    mini.post('/api/items/{item_id}', ({ request }) => ({ id: request.path_params.item_id }));
    assert.equal(mini.staticRoutes.has('/api/ping'), true);
    assert.equal(mini.paramRoutes.length, 1);

    await withTempWorkspace(async (root: string) => {
      const srv = await startTestServer(root);
      try {
        const statusRes = await srv.request('/api/status');
        assert.equal(statusRes.status, 200);
        assert.equal((statusRes.json as { name?: string }).name, 'autoSkill');

        const methodMismatch = await srv.request('/api/projects', { method: 'DELETE' });
        assert.equal(methodMismatch.status, 405);

        const revRes = await srv.request('/api/state-revision');
        assert.equal(revRes.status, 200);
        const etag = revRes.headers.get('etag');
        assert.ok(etag);

        const cachedRes = await srv.request('/api/state-revision', {
          headers: { 'If-None-Match': etag },
        });
        assert.equal(cachedRes.status, 304);
      } finally {
        await srv.close();
      }
    });
  });

  void it('manages project case folders strictly by folder_id with revision conflict protection', async () => {
    await withTempWorkspace(async (root: string) => {
      projects.createProject('工单中心', 'https://tickets.example.test', '客服', 'ticket-hub', root);
      const apiCase = {
        ...builder.api_case('TC-API-001', '创建工单', 'POST', '/api/tickets', { status: 201 }, {
          module: '工单',
        }),
        requirement_ids: ['REQ-001'],
      };
      projects.saveCases('ticket-hub', [apiCase], {
        requirementRecords: [{ id: 'REQ-001', module: '工单', title: '工单流转', source: 'spec' }],
        root,
      });

      const srv = await startTestServer(root);
      const req = srv.request as (
        path: string,
        opts?: { method?: string; headers?: Record<string, string>; body?: unknown },
      ) => Promise<{
        status: number;
        headers: Headers;
        json: { revision?: number; folders?: Array<{ id?: string; name?: string }>; assignments?: Record<string, string> };
      }>;
      try {
        const initial = await req('/api/projects/ticket-hub/folders');
        assert.equal(initial.status, 200);

        const created = await req('/api/projects/ticket-hub/folders', {
          method: 'POST',
          body: { name: '核心回归', expected_revision: initial.json.revision },
        });
        assert.equal(created.status, 200);
        const folder = created.json.folders?.find((f) => f.name === '核心回归');
        assert.ok(folder?.id);

        const stale = await req(`/api/projects/ticket-hub/folders/${folder.id}`, {
          method: 'PATCH',
          body: { name: '过期重命名', expected_revision: initial.json.revision },
        });
        assert.equal(stale.status, 409);

        const moved = await req('/api/projects/ticket-hub/folders/move-cases', {
          method: 'POST',
          body: {
            case_ids: ['TC-API-001'],
            folder_id: folder.id,
            expected_revision: created.json.revision,
          },
        });
        assert.equal(moved.status, 200);
        assert.equal(moved.json.assignments?.['TC-API-001'], folder.id);
      } finally {
        await srv.close();
      }
    });
  });

  void it('maps DSH plugin host operations and bundled skill metadata deterministically', async () => {
    assert.equal(pluginIndex.name, 'autoskill');
    const skills = await pluginIndex.bundledSkills();
    assert.ok(Array.isArray(skills) && skills.length >= 2);
    assert.equal(skills[0]?.name, 'autoskill');

    const binding = { id: 'bind-1', project_id: 'proj-alpha', task_session_id: 'sess-1', run_id: 'run-42', report_id: 'rep-9' };
    const identity = hostOps.identityOf('host-sess-1', binding, {});
    assert.equal(identity.project_id, 'proj-alpha');
    assert.equal(identity.binding_id, 'bind-1');

    assert.equal(hostOps.readRoute('run', { limit: 10 }, binding), '/api/runs/run-42?limit=10&compact=true');
    assert.equal(hostOps.readRoute('report', {}, binding), '/api/task-reports/rep-9?compact=true');

    const startSpec = hostOps.taskRoute('run.start', { family: 'replay', case_ids: ['TC-API-001'] }, identity, 'req-key-1');
    assert.equal(startSpec.path, '/api/execution-requests');
    assert.equal(startSpec.body?.idempotency_key, 'req-key-1');
    assert.equal((startSpec.body?.request as { project_id?: string } | undefined)?.project_id, 'proj-alpha');
    assert.throws(
      () => hostOps.taskRoute('run.start', { family: 'invalid' }, identity, 'req-key-2'),
      /family: replay/,
    );
  });

  void it('resolves packaged sibling autoskill/ layout and browser-draft module without skills/ directory', async () => {
    await withTempWorkspace(async (root: string) => {
      cpSync(join(REPO_ROOT, 'plugin'), join(root, 'plugin'), { recursive: true });
      mkdirSync(join(root, 'autoskill/app/autoskill'), { recursive: true });
      writeFileSync(join(root, 'autoskill/SKILL.md'), '---\nname: autoskill\ndescription: stub\n---\n', 'utf8');
      writeFileSync(
        join(root, 'autoskill/app/autoskill/browser-draft.mts'),
        'export function assertFormalBrowserWriteAllowed() { return { allowed: true }; }\n',
        'utf8',
      );

      const packagedIndex = await import(pathToFileURL(join(root, 'plugin/index.mts')).href);
      const { HostService } = await import(pathToFileURL(join(root, 'plugin/host-service.mts')).href);
      const expectedSkillDir = join(root, 'autoskill');
      const expectedDraftUrl = pathToFileURL(join(root, 'autoskill/app/autoskill/browser-draft.mts')).href;

      assert.equal(packagedIndex.SKILL_DIR, expectedSkillDir);
      assert.equal(packagedIndex.skillAppModuleUrl('browser-draft.mts'), expectedDraftUrl);
      const draft = await import(packagedIndex.skillAppModuleUrl('browser-draft.mts'));
      assert.equal(typeof draft.assertFormalBrowserWriteAllowed, 'function');

      const svc = new HostService({
        host: 'dsh',
        origin: 'http://127.0.0.1:19999',
        dataRoot: join(root, 'host-journal'),
      });
      await svc.assertBrowserPreSendGate('host-packaged', { session: 's1', args: ['click', '@e1'] }, '', undefined);
    });
  });

  void it('provides complete functional test_case_document on all demo cases', () => {
    const cases = demo.cases() as Array<Parameters<typeof missingFunctionalFields>[0] & { id: string }>;
    assert.equal(cases.length, 11);
    for (const item of cases) {
      assert.deepEqual(missingFunctionalFields(item), [], `demo case ${item.id} missing functional fields`);
    }
  });
});
