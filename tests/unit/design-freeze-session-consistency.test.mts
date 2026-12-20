import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostService } from '../../plugin/host-service.mts';
import * as hostBindings from '../../skills/autoskill/app/autoskill/host-bindings.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { resolveOrAutoBindProject } from '../../skills/autoskill/app/autoskill/server/app-browser-state.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

type JsonRecord = Record<string, unknown>;

interface TestAgent {
  agentId: string;
  session: { id: string; agentId: string };
}

interface ListedBinding {
  id?: string;
  task_session_id?: string;
  project_id?: string | null;
}

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function completedData(result: unknown, label: string): JsonRecord {
  const envelope = asRecord(result);
  assert.equal(
    envelope.request_state,
    'completed',
    `${label} failed: ${JSON.stringify(result)}`,
  );
  return asRecord(envelope.data);
}

function selectedBinding(hostSessionId: string): ListedBinding {
  const listed = hostBindings.listBindings('dsh', hostSessionId) as {
    selection?: { binding_id?: string | null };
    bindings?: { items?: ListedBinding[] };
  };
  const selectedId = listed.selection?.binding_id ?? null;
  assert.ok(selectedId, `host session ${hostSessionId} has no selected binding`);
  const binding = (listed.bindings?.items ?? []).find((item) => item.id === selectedId);
  assert.ok(binding, `selected binding ${selectedId} was not listed`);
  return binding;
}

function makeAgent(hostSessionId: string): TestAgent {
  return {
    agentId: 'main',
    session: { id: hostSessionId, agentId: 'main' },
  };
}

async function freezeDesign(
  service: HostService,
  agent: TestAgent,
  projectId: string,
  pageUrl: string,
  tag: string,
  bindFirst: boolean,
): Promise<{ designHash: string; bindingTaskSession: string }> {
  let bindingTaskSession = '';
  if (bindFirst) {
    const bound = completedData(await service.task(agent, {
      operation: 'binding.put',
      request_id: `${tag}-bind`,
      payload: { project_id: projectId },
    }), 'binding.put');
    bindingTaskSession = stringField(asRecord(bound.binding).task_session_id);
  }

  completedData(await service.task(agent, {
    operation: 'inventory.scan',
    request_id: `${tag}-scan`,
    payload: {
      project_id: projectId,
      pages: [{
        url: pageUrl,
        module: 'form',
        visible_controls: [{
          feature_id: 'F_FORM',
          role: 'button',
          label: 'Submit',
          selector: '#submit',
        }],
      }],
    },
  }), 'inventory.scan');

  completedData(await service.task(agent, {
    operation: 'design.append',
    request_id: `${tag}-append`,
    payload: {
      project_id: projectId,
      features: [{
        feature_id: 'F_FORM',
        module: 'form',
        name: 'Submit form',
        kind: 'action',
        page_url: pageUrl,
      }],
      scenarios: [
        {
          scenario_id: 'S_FORM_OK',
          feature_id: 'F_FORM',
          type: '正常',
          method: 'equivalence',
          expect_outcome: 'accept',
          expected: 'Submit succeeds',
        },
        {
          scenario_id: 'S_FORM_INVALID',
          feature_id: 'F_FORM',
          type: '失败',
          method: 'equivalence',
          expect_outcome: 'reject',
          expected: 'Invalid input is rejected',
        },
      ],
    },
  }), 'design.append');

  const reviewed = completedData(await service.task(agent, {
    operation: 'design.review',
    request_id: `${tag}-review`,
    payload: { project_id: projectId, freeze: true, full: true },
  }), 'design.review');
  assert.equal(reviewed.approved, true);
  const designHash = stringField(reviewed.design_hash);
  assert.match(designHash, /^[0-9a-f]{64}$/);
  return { designHash, bindingTaskSession };
}

void test('design.review(freeze:true) and later browser open share one DSH task session', async () => {
  await withTempWorkspace(async (root) => {
    const projectId = 'proj-freeze-design-first';
    const pageUrl = 'https://example.test/form';
    projects.createProject('Design first', 'https://example.test', 'test', projectId, root);
    const srv = await startTestServer(root);
    try {
      const hostSessionId = 'session-harness-design-first';
      const agent = makeAgent(hostSessionId);
      const service = new HostService({ origin: srv.baseUrl, workspace: root });

      const frozen = await freezeDesign(service, agent, projectId, pageUrl, 'design-first', true);
      assert.match(frozen.bindingTaskSession, /^dsh-[0-9a-f]{12}$/);
      const designTaskSession = frozen.bindingTaskSession;
      const lifecycleBeforeOpen = testingMod.getLifecycle(projectId, {
        taskId: designTaskSession,
        session: designTaskSession,
        root,
      });
      assert.equal(lifecycleBeforeOpen.phase, 'READY');
      assert.equal(lifecycleBeforeOpen.design_hash, frozen.designHash);

      const browserRequest = service.buildBrowserRequest(agent, { args: ['open', pageUrl] });
      resolveOrAutoBindProject({
        projectId,
        hostSessionId,
        taskSessionId: frozen.bindingTaskSession,
        browserSession: browserRequest.body.session,
        targetUrl: pageUrl,
        dshHost: true,
      });

      const opened = selectedBinding(hostSessionId);
      assert.ok(opened.task_session_id, 'auto-bound task_session_id must be non-empty');
      assert.equal(opened.task_session_id, designTaskSession);

      const lifecycleAfterOpen = testingMod.getLifecycle(projectId, {
        taskId: opened.task_session_id,
        session: opened.task_session_id,
        root,
      });
      assert.equal(lifecycleAfterOpen.phase, 'READY');
      assert.equal(lifecycleAfterOpen.design_hash, frozen.designHash);
    } finally {
      await srv.close();
    }
  });
});

void test('browser open first then design.review(freeze:true) keeps the same DSH task session', async () => {
  await withTempWorkspace(async (root) => {
    const projectId = 'proj-freeze-open-first';
    const pageUrl = 'https://example.test/form';
    projects.createProject('Open first', 'https://example.test', 'test', projectId, root);
    const srv = await startTestServer(root);
    try {
      const hostSessionId = 'session-harness-open-first';
      const agent = makeAgent(hostSessionId);
      const service = new HostService({ origin: srv.baseUrl, workspace: root });

      const browserRequest = service.buildBrowserRequest(agent, { args: ['open', pageUrl] });
      resolveOrAutoBindProject({
        projectId,
        hostSessionId,
        taskSessionId: '',
        browserSession: browserRequest.body.session,
        targetUrl: pageUrl,
        dshHost: true,
      });
      const opened = selectedBinding(hostSessionId);
      assert.ok(opened.task_session_id, 'open auto-bind must establish a task_session_id');
      assert.equal(opened.task_session_id, browserRequest.body.session);

      const frozen = await freezeDesign(service, agent, projectId, pageUrl, 'open-first', false);
      const lifecycle = testingMod.getLifecycle(projectId, {
        taskId: opened.task_session_id,
        session: opened.task_session_id,
        root,
      });
      assert.equal(lifecycle.phase, 'READY');
      assert.equal(lifecycle.design_hash, frozen.designHash);
      assert.equal(selectedBinding(hostSessionId).task_session_id, opened.task_session_id);
    } finally {
      await srv.close();
    }
  });
});
