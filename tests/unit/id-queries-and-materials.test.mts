import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as contextService from '../../skills/autoskill/app/autoskill/context-service.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

void describe('ID-only queries (zero backward compatibility) & O(1) material indexing', () => {
  void it('resolves project context strictly by project ID or site URL and rejects display-name queries', async () => {
    await withTempWorkspace((root: string) => {
      projects.createProject('支付结算中台', 'https://billing.example.test', '金融', 'pay-hub', root);

      const byId = contextService.resolveContext('pay-hub') as { matched: boolean; matched_by?: string; project?: { id: string } };
      assert.equal(byId.matched, true);
      assert.equal(byId.matched_by, 'id');
      assert.equal(byId.project?.id, 'pay-hub');

      const byUrl = contextService.resolveContext('https://billing.example.test/checkout') as { matched: boolean; matched_by?: string; project?: { id: string } };
      assert.equal(byUrl.matched, true);
      assert.equal(byUrl.matched_by, 'url');
      assert.equal(byUrl.project?.id, 'pay-hub');

      assert.throws(
        () => contextService.resolveContext('支付结算中台'),
        /项目 支付结算中台 不存在/,
      );

      const unmatched = contextService.resolveContext('https://unknown.example.test/home');
      assert.equal(unmatched.matched, false);
      assert.equal(unmatched.projects?.length, 1);
      assert.equal(unmatched.projects?.[0]?.id, 'pay-hub');
    });
  });

  void it('serves knowledge CRUD exclusively by {file_id} and removes legacy ?file= / path routes', async () => {
    await withTempWorkspace(async (root: string) => {
      projects.createProject('会员权益系统', 'https://member.example.test', '会员', 'member-crm', root);
      const srv = await startTestServer(root);
      const req = srv.request as (
        path: string,
        opts?: { method?: string; headers?: Record<string, string>; body?: unknown },
      ) => Promise<{
        status: number;
        json: {
          workspace_identity?: string;
          items?: Array<{ id: string; name: string; sha256: string }>;
          id?: string;
          title?: string;
          sha256?: string;
          content_revision?: string;
          deleted?: boolean;
          matches?: Array<{ id: string }>;
        };
      }>;
      try {
        // Legacy name/path routes are completely gone (404)
        const legacyQuery = await req('/api/project-materials/member-crm/knowledge?file=index.md&all=1');
        assert.equal(legacyQuery.status, 404);
        const legacyPath = await req('/api/projects/member-crm/knowledge/index.md');
        assert.equal(legacyPath.status, 404);

        const inv = await req('/api/project-materials/member-crm?category=knowledge');
        assert.equal(inv.status, 200);
        const wsId = inv.json.workspace_identity ?? '';
        const indexItem = inv.json.items?.find((item) => item.name === 'index.md');
        assert.ok(indexItem);
        assert.match(indexItem.id, /^[a-f0-9]{64}$/);

        const readInitial = await req(`/api/project-materials/member-crm/knowledge/${indexItem.id}?all=1`);
        assert.equal(readInitial.status, 200);
        assert.equal(readInitial.json.id, indexItem.id);
        assert.equal(readInitial.json.content_revision, indexItem.sha256);

        const created = await req(
          `/api/project-materials/member-crm/knowledge?expected_workspace=${encodeURIComponent(wsId)}`,
          {
            method: 'POST',
            body: { name: 'points/rules.md', content: '# 积分扣减规则\n\n积分冻结后 15 分钟自动释放。\n' },
          },
        );
        assert.equal(created.status, 200);
        assert.match(created.json.id ?? '', /^[a-f0-9]{64}$/);
        assert.equal(created.json.title, '积分扣减规则');

        const dupCreate = await req(
          `/api/project-materials/member-crm/knowledge?expected_workspace=${encodeURIComponent(wsId)}`,
          {
            method: 'POST',
            body: { name: 'points/rules.md', content: '# 覆盖尝试\n' },
          },
        );
        assert.ok(dupCreate.status >= 400);

        const updated = await req(
          `/api/project-materials/member-crm/knowledge/${created.json.id}?expected_workspace=${encodeURIComponent(wsId)}`,
          {
            method: 'PUT',
            body: {
              content: '# 积分扣减规则\n\n积分冻结后 30 分钟自动释放，支持幂等冲正。\n',
              expected_hash: created.json.sha256,
            },
          },
        );
        assert.equal(updated.status, 200);
        assert.equal(updated.json.id, created.json.id);
        assert.notEqual(updated.json.sha256, created.json.sha256);

        const staleUpdate = await req(
          `/api/project-materials/member-crm/knowledge/${created.json.id}?expected_workspace=${encodeURIComponent(wsId)}`,
          {
            method: 'PUT',
            body: { content: '# 过期写入\n', expected_hash: created.json.sha256 },
          },
        );
        assert.ok(staleUpdate.status >= 400);

        const searched = await req('/api/projects/member-crm/knowledge-search?q=%E5%86%B2%E6%AD%A3');
        assert.equal(searched.status, 200);
        assert.equal(searched.json.matches?.length, 1);
        assert.equal(searched.json.matches?.[0]?.id, created.json.id);

        const removed = await req(
          `/api/project-materials/member-crm/knowledge/${created.json.id}?expected_workspace=${encodeURIComponent(wsId)}`,
          {
            method: 'DELETE',
            body: { expected_hash: updated.json.sha256 },
          },
        );
        assert.equal(removed.status, 200);
        assert.equal(removed.json.deleted, true);
        assert.equal(removed.json.id, created.json.id);

        const readAfterDelete = await req(`/api/project-materials/member-crm/knowledge/${created.json.id}?all=1`);
        assert.ok(readAfterDelete.status >= 400);
      } finally {
        await srv.close();
      }
    });
  });

  void it('invalidates stat-cached credentials snapshot immediately on setSecret and deleteSecret', async () => {
    await withTempWorkspace((root: string) => {
      assert.equal(secrets.getSecret('MOCK_AUTH_KEY', root), null);
      secrets.setSecret('MOCK_AUTH_KEY', 'mock-v1', root);
      secrets.setSecret('MOCK_SECOND_KEY', 'mock-v2', root);

      assert.deepEqual(secrets.getSecrets(['MOCK_AUTH_KEY', 'MOCK_SECOND_KEY', 'MOCK_MISSING'], root), {
        MOCK_AUTH_KEY: 'mock-v1',
        MOCK_SECOND_KEY: 'mock-v2',
        MOCK_MISSING: null,
      });

      secrets.setSecret('MOCK_AUTH_KEY', 'mock-v1-rotated', root);
      assert.equal(
        secrets.resolve(`token=${'$'}{ENV:MOCK_AUTH_KEY}:${'$'}{ENV:MOCK_SECOND_KEY}`, root),
        'token=mock-v1-rotated:mock-v2',
      );

      secrets.deleteSecret('MOCK_AUTH_KEY', root);
      assert.equal(secrets.getSecret('MOCK_AUTH_KEY', root), null);
    });
  });
});
