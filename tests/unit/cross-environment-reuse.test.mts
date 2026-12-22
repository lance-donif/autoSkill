import assert from 'node:assert/strict';
import { startHttpServer } from '../support/http-harness.mts';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { chrome } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as environments from '../../skills/autoskill/app/autoskill/environments.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import { queueFlow } from '../../skills/autoskill/app/autoskill/flow.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import * as runner from '../../skills/autoskill/app/autoskill/runner.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const HAS_CHROME = Boolean(chrome());

function parseCookies(header = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

async function startAdminPortalServer({ envTag, validAccounts }: { envTag: string; validAccounts: Record<string, string> }) {
  const sessions = new Map<string, string>();
  const orders: Array<{ title: string; by: string }> = [];

  const { port, url: baseUrl, close } = await startHttpServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const cookies = parseCookies(req.headers.cookie || '');
    const token = cookies.admin_sid || '';
    const authedUser = token.startsWith(`${envTag}:`) ? sessions.get(token) : null;

    if (req.method === 'GET' && parsed.pathname === '/admin/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${envTag} Admin Login</title></head><body>
        <h1>${envTag} 管理后台登录</h1>
        <form id="login-form" method="POST" action="/api/admin/login">
          <input id="user-input" name="username" placeholder="请输入管理员账号" />
          <input id="pass-input" name="password" type="password" placeholder="请输入登录密码" />
          <button id="login-btn" type="submit">登录后台</button>
        </form>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/api/admin/login') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const form = new URLSearchParams(body);
        const u = form.get('username') || '';
        const p = form.get('password') || '';
        if (validAccounts[u] && validAccounts[u] === p) {
          const sid = `${envTag}:sid-${u}-${Date.now()}`;
          sessions.set(sid, u);
          res.writeHead(302, {
            'Set-Cookie': `admin_sid=${encodeURIComponent(sid)}; Path=/; HttpOnly`,
            Location: '/admin/dashboard',
          });
          res.end();
        } else {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<p id="login-err">账号或密码错误</p>');
        }
      });
      return;
    }

    if (!authedUser) {
      res.writeHead(302, { Location: '/admin/login' });
      res.end();
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/admin/dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${envTag} Dashboard</title></head><body>
        <div data-testid="env-banner">${envTag}-READY</div>
        <div data-testid="current-user">${authedUser}</div>
        <a href="/admin/orders">订单管理</a>
      </body></html>`);
      return;
    }

    if (req.method === 'GET' && parsed.pathname === '/admin/orders') {
      const tab = parsed.searchParams.get('tab') || 'all';
      const itemsHtml = orders.map((o) => `<li class="order-row">${o.title} (${o.by})</li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${envTag} Orders</title></head><body>
        <div data-testid="active-tab">TAB:${tab}</div>
        <div data-testid="active-operator">${authedUser}</div>
        <form method="POST" action="/api/admin/orders?tab=${encodeURIComponent(tab)}">
          <input data-testid="order-title" name="title" placeholder="订单备注" />
          <button data-testid="create-order" type="submit">新建订单</button>
        </form>
        <ul data-testid="order-list">${itemsHtml}</ul>
      </body></html>`);
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/api/admin/orders') {
      const tab = parsed.searchParams.get('tab') || 'all';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        orders.push({ title: form.get('title') || 'untitled', by: authedUser });
        res.writeHead(302, { Location: `/admin/orders?tab=${encodeURIComponent(tab)}` });
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  return { port, baseUrl, orders, close };
}

void describe('Cross-environment zero-rerecord URL, assertion, and login credential reuse', () => {
  void it('rebases absolute URLs across http<->https schemes, recorded_origins lists, and url/url_contains assertions', () => {
    // 1. Cross-scheme http <-> https rebase in absolute_url
    assert.equal(
      ir.absolute_url('https://dev.example.test:8443/admin/orders?tab=paid#top', 'http://sim.example.test:9090', 'http://dev.example.test:8443'),
      'http://sim.example.test:9090/admin/orders?tab=paid#top',
    );
    assert.equal(
      ir.absolute_url('http://dev-old.example.test:8080/v1/items', 'https://sim.example.test', [
        'http://dev-cur.example.test',
        'http://dev-old.example.test:8080',
      ]),
      'https://sim.example.test/v1/items',
    );
    // Unrelated external origin is never hijacked
    assert.equal(
      ir.absolute_url('https://cdn.example.test/logo.png', 'http://sim.example.test:9090', ['http://dev.example.test:8080']),
      'https://cdn.example.test/logo.png',
    );

    // 2. Expected URL and authority+path fragment rebase for url / url_contains assertions
    assert.equal(
      ir.rebase_expected_url('dev.example.test:8080/admin/', 'http://sim.example.test:9090', ['http://dev.example.test:8080']),
      'sim.example.test:9090/admin/',
    );
    assert.equal(
      ir.rebase_expected_url('https://dev.example.test:8080/admin/home', 'http://sim.example.test:9090', ['http://dev.example.test:8080']),
      'http://sim.example.test:9090/admin/home',
    );
    assert.equal(
      ir.rebase_expected_url('/admin/dashboard', 'http://sim.example.test:9090', ['http://dev.example.test:8080']),
      '/admin/dashboard',
    );
  });

  void it('tracks recorded_origins and allowed_origins across withEnvironment and project update --url', async () => {
    await withTempWorkspace((root) => {
      db.init(root);
      projects.createProject('跨环境商城', 'http://dev.example.test:8080', '电商', 'cross-shop', root);
      projects.updateProject('cross-shop', {
        environments: [
          { id: 'dev', name: '开发环境', base_url: 'http://dev.example.test:8080', is_default: true },
          { id: 'sim', name: '仿真环境', base_url: 'https://sim.example.test:9443' },
        ],
      }, root);

      const rawCfg = projects.config('cross-shop', root);
      const simEnv = environments.environmentOf(rawCfg, 'sim');
      const selectedSim = environments.withEnvironment(rawCfg, simEnv) as Record<string, unknown>;
      assert.equal(selectedSim.base_url, 'https://sim.example.test:9443');
      const simAllowed = selectedSim.allowed_origins as string[];
      assert.ok(simAllowed.includes('https://sim.example.test:9443'));
      assert.ok(simAllowed.includes('http://dev.example.test:8080'));
      assert.ok(ir.rebase_origins(selectedSim)!.includes('http://dev.example.test:8080'));

      // Even if an agent overwrites project update --url directly, previous base_url stays in recorded_origins
      projects.createProject('直改地址项目', 'http://legacy.example.test:7001', '后台', 'direct-url-proj', root);
      projects.updateProject('direct-url-proj', { base_url: 'http://staging.example.test:7002' }, root);
      const updatedCfg = environments.withEnvironment(projects.config('direct-url-proj', root), null) as Record<string, unknown>;
      assert.equal(updatedCfg.base_url, 'http://staging.example.test:7002');
      const updatedRecorded = updatedCfg.recorded_origins as string[];
      const updatedAllowed = updatedCfg.allowed_origins as string[];
      assert.ok(updatedRecorded.includes('http://legacy.example.test:7001'));
      assert.ok(updatedAllowed.includes('http://legacy.example.test:7001'));
      assert.ok(updatedAllowed.includes('http://staging.example.test:7002'));
    });
  });

  void it('replays hardcoded dev URLs, url_contains assertions, and --as-login credentials unmodified on simulation via --environment and project update --url', { skip: !HAS_CHROME }, async () => {
    const prevHeaded = process.env.AUTOSKILL_HEADED;
    const prevBrowser = process.env.AUTOSKILL_BROWSER;
    process.env.AUTOSKILL_HEADED = '0';
    process.env.AUTOSKILL_BROWSER = 'system';

    const devSrv = await startAdminPortalServer({
      envTag: 'DEV',
      validAccounts: { mock_dev_admin: 'mock_dev_pass' },
    });
    const simSrv = await startAdminPortalServer({
      envTag: 'SIM',
      validAccounts: {
        mock_sim_admin: 'mock_sim_pass',
        mock_envvar_admin: 'mock_envvar_pass',
        mock_direct_admin: 'mock_direct_pass',
      },
    });

    try {
      await withTempWorkspace(async (root) => {
        const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
        process.env.AUTOSKILL_CASE_SKILL = join(root, 'case-sheet');
        try {
          // Build cases recorded on DEV with hardcoded absolute DEV URLs (including https->http cross-scheme),
          // hardcoded DEV authority in url_contains, and hardcoded DEV credentials in --as-login case!
          const devAuthority = `127.0.0.1:${devSrv.port}`;
          const builtLogin = builder.ui_case(
            'TC-UI-001',
            '管理员后台登录',
            {
              start_url: `${devSrv.baseUrl}/admin/login`,
              timeout_seconds: 12,
              actions: [
                { action: 'fill', locators: [{ by: 'css', value: '#user-input' }], value: 'mock_dev_admin' },
                { action: 'fill', locators: [{ by: 'css', value: '#pass-input' }], value: 'mock_dev_pass' },
                { action: 'click', locators: [{ by: 'css', value: '#login-btn' }] },
              ],
              assertions: [
                { assertion: 'url_contains', expected: `${devAuthority}/admin/dashboard`, oracle: { source: 'explicit' } },
                { assertion: 'visible', locators: [{ by: 'testid', value: 'current-user' }], oracle: { source: 'explicit' } },
              ],
            },
            { module: '登录', risk: 'read' },
          );
          const loginCase = {
            ...builtLogin,
            requirement_ids: ['REQ-ADMIN-01'],
            extensions: { ...builtLogin.extensions, as_login: true },
          };

          const orderCase = {
            ...builder.ui_case(
              'TC-UI-002',
              '已支付标签页创建订单并核对操作人',
              {
                // Intentionally recorded with https:// scheme on dev authority to prove cross-scheme rebase to http:// sim
                start_url: `https://${devAuthority}/admin/orders`,
                timeout_seconds: 12,
                actions: [
                  { action: 'goto', url: `${devSrv.baseUrl}/admin/orders?tab=paid` },
                  { action: 'fill', locators: [{ by: 'testid', value: 'order-title' }], value: '跨环境免重录订单-{{RAND}}' },
                  { action: 'click', locators: [{ by: 'testid', value: 'create-order' }] },
                ],
                assertions: [
                  { assertion: 'url', expected: `${devSrv.baseUrl}/admin/orders?tab=paid`, oracle: { source: 'explicit' } },
                  { assertion: 'url_contains', expected: `${devAuthority}/admin/orders`, oracle: { source: 'explicit' } },
                  { assertion: 'contains', locators: [{ by: 'testid', value: 'active-tab' }], expected: 'TAB:paid', oracle: { source: 'explicit' } },
                  { assertion: 'contains', locators: [{ by: 'testid', value: 'order-list' }], expected: '跨环境免重录订单-', oracle: { source: 'explicit' } },
                ],
              },
              { module: '订单', depends_on: ['TC-UI-001'], risk: 'write' },
            ),
            requirement_ids: ['REQ-ADMIN-01'],
          };

          const runBoundSim = () => paths.withWorkspace(root, async () => {
            db.init(root);
            projects.createProject('后台跨环境套件', devSrv.baseUrl, '电商后台', 'admin-suite', root);

            // Register global platform + dev & simulation accounts with completely different credentials
            platformAccounts.upsertPlatform('plat-admin', {
              name: '后台统一认证',
              login_url: `${devSrv.baseUrl}/admin/login`,
              auth_mode: 'account_password',
            }, root);
            platformAccounts.upsertAccount('acc-dev', {
              platform_id: 'plat-admin',
              username: 'mock_dev_admin',
              password: 'mock_dev_pass',
              label: '开发管理员',
            }, root);
            platformAccounts.upsertAccount('acc-sim', {
              platform_id: 'plat-admin',
              username: 'mock_sim_admin',
              password: 'mock_sim_pass',
              label: '仿真管理员',
            }, root);

            projects.updateProject('admin-suite', {
              environments: [
                {
                  id: 'dev',
                  name: '开发环境',
                  base_url: devSrv.baseUrl,
                  is_default: true,
                  login_required: true,
                  auth_mode: 'account_password',
                  platform_id: 'plat-admin',
                  account_ids: ['acc-dev'],
                  default_account_id: 'acc-dev',
                },
                {
                  id: 'sim',
                  name: '仿真环境',
                  base_url: simSrv.baseUrl,
                  login_required: true,
                  auth_mode: 'account_password',
                  platform_id: 'plat-admin',
                  account_ids: ['acc-sim'],
                  default_account_id: 'acc-sim',
                },
                {
                  id: 'sim-vars',
                  name: '仿真变量环境',
                  base_url: simSrv.baseUrl,
                  variables: {
                    ACCOUNT_USERNAME: 'mock_envvar_admin',
                    ACCOUNT_PASSWORD: 'mock_envvar_pass',
                  },
                },
              ],
            }, root);

            // Fast in-process verification of DEV baseline and sim-vars environment/credential resolution
            const suiteCfg = projects.config('admin-suite', root);
            const devEnv = environments.environmentOf(suiteCfg, 'dev');
            const devSelected = environments.withEnvironment(suiteCfg, devEnv);
            const devAccount = environments.accountOf(suiteCfg, devEnv, null, { includePassword: true, root });
            assert.equal(devSelected.base_url, devSrv.baseUrl);
            assert.equal(devAccount?.username, 'mock_dev_admin');
            assert.equal(devAccount?.password, 'mock_dev_pass');
            assert.ok(ir.rebase_origins(devSelected)!.includes(devSrv.baseUrl));

            const simVarsEnv = environments.environmentOf(suiteCfg, 'sim-vars');
            const simVarsSelected = environments.withEnvironment(suiteCfg, simVarsEnv);
            const simVarsEnvMeta = simVarsSelected._environment as { variables?: Record<string, string> } | undefined;
            const simVarsAccount = environments.accountOf(suiteCfg, simVarsEnv, null, { includePassword: true, root });
            assert.equal(simVarsSelected.base_url, simSrv.baseUrl);
            assert.equal(simVarsAccount, null);
            assert.equal(simVarsEnvMeta?.variables?.ACCOUNT_USERNAME, 'mock_envvar_admin');
            assert.equal(simVarsEnvMeta?.variables?.ACCOUNT_PASSWORD, 'mock_envvar_pass');
            assert.ok(ir.rebase_origins(simVarsSelected)!.includes(devSrv.baseUrl));

            projects.saveCases('admin-suite', [loginCase, orderCase], {
              requirementRecords: [{ id: 'REQ-ADMIN-01', module: '订单', title: '跨环境免重录验证', source: 'spec' }],
              root,
            });
            projects.setAuth('admin-suite', { ui_case: 'TC-UI-001' }, root);

            const [queued] = await queueFlow('admin-suite', ['TC-UI-002'], 'playwright', {
              mode: 'ui',
              headed: false,
              environmentId: 'sim',
            });
            assert.ok(queued);
            await runner.execute(queued.id, false);
            const runRow = db.one('SELECT * FROM runs WHERE id = ?', [queued.id], root);
            assert.ok(runRow);
            const results = db.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id ASC', [queued.id], root);
            assert.equal(runRow.status, 'Pass', `Expected run Pass, got ${runRow.status}: ${JSON.stringify(results)}`);
            for (const row of results) {
              assert.equal(row.status, 'Pass', `Case ${row.case_id} did not pass: ${row.reason}`);
              assert.equal(executionInputs.resultEvidence(runRow, row, null, { root }), true, `Receipt evidence must remain cryptographically valid for ${row.case_id}`);
            }
          });

          // Zero-rerecord fallback when an agent runs `project update --url <simBaseUrl>` directly without environments
          const runDirectOverwrite = () => withTempWorkspace((root2) => paths.withWorkspace(root2, async () => {
            db.init(root2);
            projects.createProject('直改URL项目', devSrv.baseUrl, '电商后台', 'url-overwritten-suite', root2);
            projects.saveCases('url-overwritten-suite', [loginCase, orderCase], {
              requirementRecords: [{ id: 'REQ-ADMIN-01', module: '订单', title: '跨环境免重录验证', source: 'spec' }],
              root: root2,
            });
            projects.setAuth('url-overwritten-suite', { ui_case: 'TC-UI-001' }, root2);
            projects.updateProject('url-overwritten-suite', { base_url: simSrv.baseUrl }, root2);

            const [queued2] = await queueFlow('url-overwritten-suite', ['TC-UI-002'], 'playwright', {
              mode: 'ui',
              headed: false,
              inputs: { username: 'mock_direct_admin', password: 'mock_direct_pass' },
            });
            assert.ok(queued2);
            await runner.execute(queued2.id, false);
            const runRow2 = db.one('SELECT * FROM runs WHERE id = ?', [queued2.id], root2);
            assert.ok(runRow2);
            const results2 = db.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id ASC', [queued2.id], root2);
            assert.equal(runRow2.status, 'Pass', JSON.stringify(results2));
            for (const row of results2) {
              assert.equal(row.status, 'Pass');
              assert.equal(executionInputs.resultEvidence(runRow2, row, null, { root: root2 }), true);
            }
          }));

          await Promise.all([runBoundSim(), runDirectOverwrite()]);

          assert.equal(devSrv.orders.length, 0, 'rebased SIM runs must never hit DEV server');
          assert.equal(simSrv.orders.length, 2);
          assert.deepEqual(
            new Set(simSrv.orders.map((o) => o.by)),
            new Set(['mock_sim_admin', 'mock_direct_admin']),
          );
        } finally {
          if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
          else {
            process.env.AUTOSKILL_CASE_SKILL = prevSheet;
          }
        }
      });
    } finally {
      await Promise.all([devSrv.close(), simSrv.close()]);
      if (prevHeaded === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_HEADED');
      else {
        process.env.AUTOSKILL_HEADED = prevHeaded;
      }
      if (prevBrowser === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_BROWSER');
      else {
        process.env.AUTOSKILL_BROWSER = prevBrowser;
      }
    }
  });
});
