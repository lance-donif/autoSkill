import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as caseEditing from '../../skills/autoskill/app/autoskill/case-editing.mts';
import * as caseSubmissionNormalize from '../../skills/autoskill/app/autoskill/case-submission-normalize.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as environments from '../../skills/autoskill/app/autoskill/environments.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as compiler from '../../skills/autoskill/app/autoskill/recorder/compile.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import * as paging from '../../skills/autoskill/app/autoskill/paging.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

void describe('upstream environment SSOT and normalization invariants', () => {
  void it('auto-seeds a default environment when creating a new project', () => {
    withTempWorkspace((root: string) => {
      db.init(root);
      projects.createProject('测试商城', 'http://test.example.test/admin', '后台', 'shop-test', root);
      const cfg = projects.config('shop-test', root);
      const envs = environments.environmentList(cfg);
      assert.equal(envs.length, 1);
      assert.equal(envs[0]?.id, 'default');
      assert.equal(envs[0]?.base_url, 'http://test.example.test');
      assert.equal(envs[0]?.is_default, true);
      assert.equal(cfg.active_environment_id, 'default');

      // Updating root base_url syncs the sole default environment and keeps old origin in recorded_origins.
      projects.updateProject('shop-test', { base_url: 'http://dev.example.test' }, root);
      const updatedCfg = projects.config('shop-test', root);
      const updatedEnvs = environments.environmentList(updatedCfg);
      assert.equal(updatedEnvs.length, 1);
      assert.equal(updatedEnvs[0]?.base_url, 'http://dev.example.test');
      assert.ok(Array.isArray(updatedCfg.recorded_origins));
      assert.ok((updatedCfg.recorded_origins as string[]).includes('http://test.example.test'));
    });
  });

  void it('preserves old environment origins in recorded_origins when updating environments', () => {
    withTempWorkspace((root: string) => {
      db.init(root);
      projects.createProject('环境更新', 'http://test.local:8080', '后台', 'env-hist', root);
      projects.updateProject('env-hist', {
        environments: [{
          id: 'default',
          name: '开发环境',
          base_url: 'http://dev.local:9090',
          variables: {},
          is_default: true,
        }],
        active_environment_id: 'default',
      }, root);
      const cfg = projects.config('env-hist', root);
      assert.ok((cfg.recorded_origins as string[]).includes('http://test.local:8080'));
      assert.equal(environments.environmentOf(cfg)?.base_url, 'http://dev.local:9090');
    });
  });

  void it('normalizes case URLs and url_contains assertions by authority ignoring scheme', () => {
    assert.equal(
      ir.normalize_case_url('https://php-b2c-demo.likeshop.cn/admin?tab=1#top', 'http://php-b2c-demo.likeshop.cn'),
      '/admin?tab=1#top',
    );
    assert.equal(
      ir.normalize_case_url('https://thirdparty.example.org/oauth', 'http://php-b2c-demo.likeshop.cn'),
      'https://thirdparty.example.org/oauth',
    );
    assert.equal(
      ir.normalize_url_assertion('php-b2c-demo.likeshop.cn/admin/', 'http://php-b2c-demo.likeshop.cn'),
      '/admin/',
    );
    assert.equal(
      ir.normalize_url_assertion('https://php-b2c-demo.likeshop.cn/admin/', 'http://php-b2c-demo.likeshop.cn'),
      '/admin/',
    );
    assert.equal(
      ir.normalize_url_assertion('//php-b2c-demo.likeshop.cn/admin/', 'http://php-b2c-demo.likeshop.cn'),
      '/admin/',
    );
    assert.equal(
      ir.normalize_url_assertion('login.html', 'http://php-b2c-demo.likeshop.cn'),
      'login.html',
    );
  });

  void it('normalizes submission start_url, goto URL, and url_contains assertions with scheme mismatch', () => {
    const auto = caseSubmissionNormalize.normalizeUiAutomation(
      {
        start_url: 'https://test.example.test:8080/admin',
        actions: [
          { action: 'goto', url: 'https://test.example.test:8080/orders' },
          { action: 'click', target: 'css=#save' },
        ],
        assertions: [
          { assertion: 'url_contains', expected: 'test.example.test:8080/orders/' },
          { assertion: 'visible', target: 'css=.ok' },
        ],
      },
      { start_url: 'http://test.example.test:8080' },
      { base_url: 'http://test.example.test:8080', recorded_origins: [] },
      null,
    );
    assert.equal(auto.start_url, '/admin');
    assert.equal(auto.actions?.[0]?.url, '/orders');
    assert.equal(auto.assertions?.[0]?.expected, '/orders/');
  });

  void it('compiles as_login recordings into parameterized {{username}}/{{password}} and seeds environment account', () => {
    withTempWorkspace((root: string) => paths.withWorkspace(root, () => {
      db.init(root);
      projects.createProject('登录参数化', 'http://test.app.local:8080', '后台', 'login-param', root);
      const compiled = compiler.build(
        'login-param',
        {
          session_id: 'rec-login-1',
          started_at: '2026-12-26T00:00:00Z',
          start_url: 'https://test.app.local:8080/admin/login',
          as_login: true,
          steps: [
            {
              action: 'fill',
              value: 'test_admin',
              locators: [{ by: 'placeholder', value: '请输入账号' }],
              recording_result: { passed: true },
            },
            {
              action: 'fill',
              value: 'test_secret_123',
              locators: [{ by: 'placeholder', value: '请输入密码' }],
              recording_result: { passed: true },
            },
            {
              action: 'click',
              locators: [{ by: 'role', role: 'button', name: '登录' }],
              recording_result: { passed: true },
            },
            {
              assertion: 'url_contains',
              expected: 'test.app.local:8080/admin/',
              recording_result: { passed: true },
            },
          ],
        },
        null,
        null,
        '管理员登录',
        '登录',
        '登录',
      );
      const candidates = compiled.candidates as Array<Record<string, unknown>>;
      const uiCase = candidates[0] as {
        extensions: {
          automation: {
            start_url: string;
            actions: Array<Record<string, unknown>>;
            assertions: Array<Record<string, unknown>>;
          };
        };
      };
      assert.equal(uiCase.extensions.automation.start_url, '/admin/login');
      assert.equal(uiCase.extensions.automation.actions[0]?.value, '{{username}}');
      assert.equal(uiCase.extensions.automation.actions[1]?.value, '{{password}}');
      assert.equal(uiCase.extensions.automation.assertions[0]?.expected, '/admin/');

      const cfg = projects.config('login-param', root);
      const env = environments.environmentOf(cfg);
      assert.ok(env);
      assert.equal(env.login_required, true);
      assert.equal(env.auth_mode, 'account_password');
      assert.ok(env.default_account_id);
      const acc = platformAccounts.getAccount(env.default_account_id, { includePassword: true, root });
      assert.ok(acc);
      assert.equal(acc.username, 'test_admin');
      assert.equal(acc.password, 'test_secret_123');
    }));
  });

  void it('fails loud in case-editing when start_url is changed to an unauthorized external origin', () => {
    withTempWorkspace((root: string) => paths.withWorkspace(root, () => {
      db.init(root);
      projects.createProject('编辑校验', 'http://test.edit.local:8080', '后台', 'edit-origin', root);
      const baseCase = {
        id: 'TC-UI-001',
        kind: 'ui',
        title: '首页可见',
        module: '首页',
        priority: 'P1',
        risk: 'read',
        lifecycle: 'active',
        revision: 1,
        schema_version: '1.1.0',
        requirement_ids: ['REQ-1'],
        preconditions: '无',
        steps: ['打开首页'],
        expected: '看到欢迎语',
        test_data: '',
        tags: [],
        source: 'manual',
        extensions: {
          automation: {
            start_url: '/',
            actions: [{ action: 'click', locators: [{ by: 'css', value: '#home' }] }],
            assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#welcome' }] }],
          },
        },
      };
      projects.saveCases('edit-origin', [baseCase as unknown as Parameters<typeof projects.saveCases>[1][number]], {
        requirementRecords: [{ id: 'REQ-1', module: '首页', title: '首页', source: 'spec' }],
        root,
      });
      const current = projects.case('edit-origin', 'TC-UI-001', root) as typeof baseCase;
      const rev = paging.revision(current);
      const editInfo = caseEditing.editing(current as unknown as Parameters<typeof caseEditing.editing>[0]);
      const modified = structuredClone(current);
      modified.extensions.automation.start_url = 'https://evil-or-dev.example.org/admin';
      (modified.extensions.automation.actions[0] as Record<string, unknown>)._edit_id = editInfo.actions[0]?.id;
      assert.throws(
        () => caseEditing.save('edit-origin', 'TC-UI-001', modified, rev),
        /不在项目环境白名单中/,
      );
    }));
  });
});
