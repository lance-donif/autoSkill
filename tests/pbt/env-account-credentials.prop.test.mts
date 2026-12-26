import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import { isPositiveLoginFlow } from '../../skills/autoskill/app/autoskill/case-key.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as environments from '../../skills/autoskill/app/autoskill/environments.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as compiler from '../../skills/autoskill/app/autoskill/recorder/compile.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import {
  accountRuntimeVars,
  effectiveAuth,
  resolveEffectiveUiReplayCase,
  type AuthResolutionContext,
} from '../../skills/autoskill/app/autoskill/runner-session-auth.mts';
import type { RunnerCase } from '../../skills/autoskill/app/autoskill/runner-types.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const TOKEN_GEN = gen.string({ charset: 'alphanumeric', minLength: 4, maxLength: 12 });
const SCHEME_GEN = gen.constantFrom('http', 'https');
const HOST_GEN = gen.constantFrom(
  'test.shop.local',
  'dev.portal.internal',
  '127.0.0.1',
  'qa-admin.example.test',
  '172.16.141.30',
);
const PORT_GEN = gen.constantFrom('', ':8080', ':5030', ':9443', ':3000');
const PATH_GEN = gen.constantFrom('/admin', '/admin/login', '/orders/list', '/v1/dashboard', '/');
const QUERY_GEN = gen.constantFrom('', '?tab=1', '?page=2&sort=desc');
const HASH_GEN = gen.constantFrom('', '#top', '#/users/list');

const LOGIN_PATH_GEN = gen.constantFrom('/login', '/admin/login', '/signin', '/auth/login');
const POSITIVE_LOGIN_TITLE_GEN = gen.constantFrom(
  '管理员登录',
  '后台正常登录',
  '用户登录进入工作台',
  'Sign in to admin',
);
const USER_PLACEHOLDER_GEN = gen.constantFrom('请输入账号', '请输入用户名', 'Username', '手机号');
const PASS_PLACEHOLDER_GEN = gen.constantFrom('请输入密码', 'Password', '登录密码');

type CompiledCandidate = {
  extensions: {
    automation: {
      start_url: string;
      actions: Array<Record<string, unknown>>;
      assertions: Array<Record<string, unknown>>;
    };
  };
};

void describe('PBT — Cross-environment URL normalization, multi-account switching, and login credential invariants', () => {
  propTest(
    'P1: URL and URL-assertion normalization strips matching authority (scheme-agnostic), is idempotent, preserves third-party origins, and round-trips across environments',
    property(
      SCHEME_GEN,
      SCHEME_GEN,
      HOST_GEN,
      PORT_GEN,
      HOST_GEN,
      PORT_GEN,
      PATH_GEN,
      QUERY_GEN,
      HASH_GEN,
      (schemeA, schemeB, hostA, portA, hostB, portB, path, query, hash) => {
        const originA = `${schemeA}://${hostA}${portA}`;
        const flippedSchemeA = schemeA === 'http' ? 'https' : 'http';
        const originB = `${schemeB}://${hostB}${portB}`;
        const suffix = `${path}${query}${hash}`;
        const fullOnA = `${flippedSchemeA}://${hostA}${portA}${suffix}`;
        const thirdParty = `https://sso-thirdparty.example.org${suffix}`;

        const norm = ir.normalize_case_url(fullOnA, originA);
        assert.equal(norm, suffix);
        assert.equal(ir.normalize_case_url(norm, originA), suffix, 'normalize_case_url must be idempotent');
        assert.equal(ir.normalize_case_url(thirdParty, originA), thirdParty, 'third-party URL must stay intact');

        const rebasedToB = ir.absolute_url(norm, originB);
        assert.equal(rebasedToB, `${originB}${suffix}`, 'normalized URL must rebase cleanly to env B');

        const authA = `${hostA}${portA}`;
        assert.equal(ir.normalize_url_assertion(`${flippedSchemeA}://${authA}${path}`, originA), path);
        assert.equal(ir.normalize_url_assertion(`//${authA}${path}`, originA), path);
        assert.equal(ir.normalize_url_assertion(`${authA}${path}`, originA), path);
        assert.equal(ir.normalize_url_assertion(thirdParty, originA), thirdParty);
      },
    ).withOptions({ maxRuns: 80 }),
  );

  propTest(
    'P2: Both as_login and standalone positive login recordings auto-parameterize credentials and seed default env account',
    property(
      gen.bool(),
      SCHEME_GEN,
      HOST_GEN,
      PORT_GEN,
      LOGIN_PATH_GEN,
      POSITIVE_LOGIN_TITLE_GEN,
      USER_PLACEHOLDER_GEN,
      PASS_PLACEHOLDER_GEN,
      TOKEN_GEN,
      TOKEN_GEN,
      gen.bool(),
      async (asLogin, scheme, host, port, loginPath, title, userPh, passPh, rawUser, rawPass, useUrlAssert) => {
        const username = `u_${rawUser}`;
        const password = `p_${rawPass}`;
        const origin = `${scheme}://${host}${port}`;
        const flipped = `${scheme === 'http' ? 'https' : 'http'}://${host}${port}`;
        const postAssert = useUrlAssert
          ? { assertion: 'url_contains', expected: `${host}${port}/admin/dashboard`, recording_result: { passed: true } }
          : { assertion: 'visible', locators: [{ by: 'text', value: '退出登录' }], recording_result: { passed: true } };

        await withTempWorkspace((root: string) => paths.withWorkspace(root, () => {
          db.init(root);
          projects.createProject('登录PBT项目', origin, '后台', 'pbt-login', root);
          const compiled = compiler.build(
            'pbt-login',
            {
              session_id: 'rec-pbt-pos',
              started_at: '2026-12-26T00:00:00Z',
              start_url: `${flipped}${loginPath}`,
              as_login: asLogin,
              used_login: false,
              steps: [
                { action: 'fill', value: username, locators: [{ by: 'placeholder', value: userPh }], recording_result: { passed: true } },
                { action: 'fill', value: password, locators: [{ by: 'placeholder', value: passPh }], recording_result: { passed: true } },
                { action: 'click', locators: [{ by: 'role', role: 'button', name: '登录' }], recording_result: { passed: true } },
                postAssert,
              ],
            },
            null,
            null,
            title,
            '登录',
            '登录',
          );
          const candidates = compiled.candidates as CompiledCandidate[];
          const uiCase = candidates[0];
          assert.ok(uiCase, 'expected compiled UI candidate');
          assert.equal(uiCase.extensions.automation.start_url, loginPath);
          assert.equal(
            uiCase.extensions.automation.actions[0]?.value,
            '{{username}}',
            `username must be parameterized (asLogin=${String(asLogin)})`,
          );
          assert.equal(
            uiCase.extensions.automation.actions[1]?.value,
            '{{password}}',
            `password must be parameterized (asLogin=${String(asLogin)})`,
          );

          const cfg = projects.config('pbt-login', root);
          const env = environments.environmentOf(cfg);
          assert.ok(env, 'default environment must exist');
          assert.equal(env.login_required, true);
          assert.equal(env.auth_mode, 'account_password');
          assert.ok(env.default_account_id, 'default_account_id must be linked');
          const acc = platformAccounts.getAccount(env.default_account_id, { includePassword: true, root });
          assert.ok(acc);
          assert.equal(acc.username, username);
          assert.equal(acc.password, password);
        }));
      },
    ).withOptions({ maxRuns: 16 }),
  );

  propTest(
    'P3: Negative login tests, post-login business forms, and multi-password forms are NEVER misclassified as positive logins or stripped of literals',
    property(
      gen.constantFrom(
        'empty_password',
        'empty_username',
        'wrong_password_neutral_title',
        'post_login_business_form',
        'multi_password_form',
      ),
      TOKEN_GEN,
      TOKEN_GEN,
      async (scenario, rawUser, rawPass) => {
        const userVal = scenario === 'empty_username' ? '' : `user_${rawUser}`;
        const passVal = scenario === 'empty_password' ? '' : `pass_${rawPass}`;
        const origin = 'http://neg-pbt.local:8080';

        const steps = scenario === 'multi_password_form'
          ? [
              { action: 'fill', value: userVal, locators: [{ by: 'placeholder', value: '请输入账号' }], recording_result: { passed: true } },
              { action: 'fill', value: passVal, locators: [{ by: 'css', value: 'input[name="password"][type="password"]' }], recording_result: { passed: true } },
              { action: 'fill', value: passVal, locators: [{ by: 'css', value: 'input[name="confirm_password"][type="password"]' }], recording_result: { passed: true } },
              { action: 'click', locators: [{ by: 'role', role: 'button', name: '提交' }], recording_result: { passed: true } },
              { assertion: 'visible', locators: [{ by: 'text', value: '提交成功' }], recording_result: { passed: true } },
            ]
          : [
              { action: 'fill', value: userVal, locators: [{ by: 'placeholder', value: '请输入账号' }], recording_result: { passed: true } },
              { action: 'fill', value: passVal, locators: [{ by: 'placeholder', value: '请输入密码' }], recording_result: { passed: true } },
              { action: 'click', locators: [{ by: 'role', role: 'button', name: '登录' }], recording_result: { passed: true } },
              scenario === 'post_login_business_form'
                ? { assertion: 'visible', locators: [{ by: 'text', value: '保存成功' }], recording_result: { passed: true } }
                : { assertion: 'contains', expected: scenario === 'wrong_password_neutral_title' ? '密码错误' : '不能为空', locators: [{ by: 'css', value: '.err' }], recording_result: { passed: true } },
            ];

        const title = scenario === 'wrong_password_neutral_title'
          ? '登录提交'
          : (scenario === 'post_login_business_form'
            ? '后台管理表单提交'
            : (scenario === 'multi_password_form' ? '登录安全表单' : '登录校验'));
        const startUrl = scenario === 'post_login_business_form' ? `${origin}/admin/users/new` : `${origin}/admin/login`;

        if (scenario !== 'post_login_business_form') {
          assert.equal(
            isPositiveLoginFlow({
              kind: 'ui',
              title,
              start_url: startUrl,
              actions: steps.filter((s) => 'action' in s),
              assertions: steps.filter((s) => 'assertion' in s),
            }),
            false,
            `isPositiveLoginFlow must be false for scenario=${scenario}`,
          );
        }

        await withTempWorkspace((root: string) => paths.withWorkspace(root, () => {
          db.init(root);
          projects.createProject('负例PBT项目', origin, '后台', 'pbt-neg', root);
          const compiled = compiler.build(
            'pbt-neg',
            {
              session_id: `rec-neg-${scenario}`,
              started_at: '2026-12-26T00:00:00Z',
              start_url: startUrl,
              as_login: false,
              used_login: scenario === 'post_login_business_form',
              steps,
            },
            null,
            null,
            title,
            '测试',
            '测试',
          );
          const candidates = compiled.candidates as CompiledCandidate[];
          const uiCase = candidates[0];
          assert.ok(uiCase);
          assert.equal(uiCase.extensions.automation.actions[0]?.value, userVal, `username literal must stay intact (${scenario})`);
          assert.equal(uiCase.extensions.automation.actions[1]?.value, passVal, `password literal must stay intact (${scenario})`);

          const cfg = projects.config('pbt-neg', root);
          const env = environments.environmentOf(cfg);
          assert.notEqual(env?.login_required, true, `negative/business form must not mutate env login_required (${scenario})`);
          assert.equal(platformAccounts.listAccounts({ root }).length, 0, `no fake account may be seeded (${scenario})`);
        }));
      },
    ).withOptions({ maxRuns: 15 }),
  );

  propTest(
    'P4: Multi-env & multi-account switching auto-reconciles active account and resolves credentials across standalone, override, negative, and post-login UI replay cases',
    property(
      TOKEN_GEN,
      TOKEN_GEN,
      TOKEN_GEN,
      TOKEN_GEN,
      TOKEN_GEN,
      TOKEN_GEN,
      gen.bool(),
      async (uA1, pA1, uB1, pB1, uB2, pB2, usePerCaseOverride) => {
        await withTempWorkspace((root: string) => paths.withWorkspace(root, () => {
          db.init(root);
          projects.createProject('多环境多账号', 'http://test.env.local:8080', '后台', 'multi-env', root);
          platformAccounts.upsertAccount('acc-a1', { label: '测试账号1', username: `a1_${uA1}`, password: `pa1_${pA1}` }, root);
          platformAccounts.upsertAccount('acc-b1', { label: '开发账号1', username: `b1_${uB1}`, password: `pb1_${pB1}` }, root);
          platformAccounts.upsertAccount('acc-b2', { label: '开发账号2', username: `b2_${uB2}`, password: `pb2_${pB2}` }, root);

          projects.updateProject('multi-env', {
            environments: [
              {
                id: 'test',
                name: '测试环境',
                base_url: 'http://test.env.local:8080',
                login_required: true,
                auth_mode: 'account_password',
                account_ids: ['acc-a1'],
                default_account_id: 'acc-a1',
                is_default: true,
              },
              {
                id: 'dev',
                name: '开发环境',
                base_url: 'https://dev.env.local:9443',
                login_required: true,
                auth_mode: 'account_password',
                account_ids: ['acc-b1', 'acc-b2'],
                default_account_id: 'acc-b1',
              },
            ],
            active_environment_id: 'test',
            active_account_id: 'acc-a1',
          }, root);

          // Switch active environment from test -> dev: active_account_id must auto-reconcile to dev's default (acc-b1).
          projects.updateProject('multi-env', { active_environment_id: 'dev' }, root);
          const devCfg = projects.config('multi-env', root);
          const devEnv = environments.environmentOf(devCfg);
          assert.equal(devEnv?.id, 'dev');
          const resolvedDefault = environments.accountOf(devCfg, devEnv, null, { includePassword: true, root });
          assert.equal(resolvedDefault?.id, 'acc-b1');
          assert.equal(resolvedDefault?.username, `b1_${uB1}`);
          assert.equal(resolvedDefault?.password, `pb1_${pB1}`);

          const ctx: AuthResolutionContext = {
            account: { mode: 'account', account_id: 'acc-b1', label: '开发账号1', username: `b1_${uB1}`, platform_id: '' },
            accountCredentials: {
              'acc-b1': { username: `b1_${uB1}`, password: `pb1_${pB1}` },
              'acc-b2': { username: `b2_${uB2}`, password: `pb2_${pB2}` },
            },
            overrideAccounts: {
              'acc-b2': { mode: 'account', account_id: 'acc-b2', label: '开发账号2', username: `b2_${uB2}`, platform_id: '' },
            },
            environment: { id: 'dev', name: '开发环境', login_required: true, variables: {} },
            config: { base_url: 'https://dev.env.local:9443' },
            explicitInputs: {},
            sessionScope: ['', 'dev', 'acc-b1'],
          };

          const expectedUser = usePerCaseOverride ? `b2_${uB2}` : `b1_${uB1}`;
          const expectedPass = usePerCaseOverride ? `pb2_${pB2}` : `pb1_${pB1}`;
          const expectedAccId = usePerCaseOverride ? 'acc-b2' : 'acc-b1';

          // 1) Standalone positive UI login case (NOT as_login, hardcoded old envA creds): MUST resolve to dev target account!
          const standalonePositive: RunnerCase = {
            id: 'TC-UI-LOGIN-STANDALONE',
            kind: 'ui',
            title: '后台正常登录',
            extensions: {
              ...(usePerCaseOverride ? { auth_override: { mode: 'account', account_id: 'acc-b2' } } : {}),
              automation: {
                start_url: '/admin/login',
                actions: [
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入账号' }], value: `a1_${uA1}` },
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入密码' }], value: `pa1_${pA1}` },
                  { action: 'click', locators: [{ by: 'role', role: 'button', name: '登录' }] },
                ],
                assertions: [{ assertion: 'url_contains', expected: '/admin/dashboard' }],
              },
            },
          };
          const [authMode, acctMeta, scope, err] = effectiveAuth(ctx, standalonePositive);
          assert.equal(err, '');
          assert.equal(acctMeta.account_id, expectedAccId);

          const effectivePos = resolveEffectiveUiReplayCase(ctx, standalonePositive, { signedIn: false, authMode, scope });
          assert.equal(effectivePos.extensions?.automation?.actions?.[0]?.value, expectedUser);
          assert.equal(effectivePos.extensions?.automation?.actions?.[1]?.value, expectedPass);

          // 2) Negative login case (neutral title + wrong password assertion): MUST keep literal wrong password untouched!
          const negativeWrongPass: RunnerCase = {
            id: 'TC-UI-LOGIN-NEG',
            kind: 'ui',
            title: '登录提交',
            extensions: {
              automation: {
                start_url: '/admin/login',
                actions: [
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入账号' }], value: '{{username}}' },
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入密码' }], value: 'wrong_literal_999' },
                  { action: 'click', locators: [{ by: 'role', role: 'button', name: '登录' }] },
                ],
                assertions: [{ assertion: 'contains', expected: '密码错误', locators: [{ by: 'css', value: '.err' }] }],
              },
            },
          };
          const effectiveNeg = resolveEffectiveUiReplayCase(ctx, negativeWrongPass, { signedIn: false, authMode, scope });
          assert.equal(effectiveNeg.extensions?.automation?.actions?.[0]?.value, '{{username}}');
          assert.equal(effectiveNeg.extensions?.automation?.actions?.[1]?.value, 'wrong_literal_999');

          // 3) Post-login business form (signedIn=true, e.g. create sub-admin): MUST keep literal form fields untouched!
          const postLoginForm: RunnerCase = {
            id: 'TC-UI-CREATE-SUBADMIN',
            kind: 'ui',
            title: '管理员表单',
            extensions: {
              automation: {
                start_url: '/admin/users/new',
                actions: [
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入账号' }], value: 'new_sub_user' },
                  { action: 'fill', locators: [{ by: 'placeholder', value: '请输入密码' }], value: 'init_sub_pass' },
                  { action: 'click', locators: [{ by: 'role', role: 'button', name: '保存' }] },
                ],
                assertions: [{ assertion: 'visible', locators: [{ by: 'text', value: '保存成功' }] }],
              },
            },
          };
          const effectiveBusiness = resolveEffectiveUiReplayCase(ctx, postLoginForm, { signedIn: true, authMode, scope });
          assert.equal(effectiveBusiness.extensions?.automation?.actions?.[0]?.value, 'new_sub_user');
          assert.equal(effectiveBusiness.extensions?.automation?.actions?.[1]?.value, 'init_sub_pass');

          // 4) Runtime variable expansion for {{username}} / {{password}} uses the scoped account.
          const vars = accountRuntimeVars(ctx.accountCredentials, acctMeta.account_id);
          ir.with_expansion_scope(() => {
            ir.set_variables(vars);
            assert.equal(ir.expand('{{username}}'), expectedUser);
            assert.equal(ir.expand('{{password}}'), expectedPass);
          });
        }));
      },
    ).withOptions({ maxRuns: 12 }),
  );
});
