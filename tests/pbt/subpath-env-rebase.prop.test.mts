import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/node';
import * as db from '../../skills/autoskill/app/autoskill/database.mts';
import * as environments from '../../skills/autoskill/app/autoskill/environments.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import { withTempWorkspace } from '../support/tear-runner.mts';

const SCHEME_GEN = gen.constantFrom('http', 'https');
const HOST_GEN = gen.constantFrom(
  'todomvc.com',
  '127.0.0.1:8080',
  'staging.example.test:9443',
  'app.internal',
);
const SUBPATH_BASE_GEN = gen.constantFrom(
  '/examples/react/dist/',
  '/examples/vue/dist/',
  '/examples/react-redux/dist',
  '/examples/polymer/index.html',
  '/v1.0/',
  '/v1.0',
  '/app.v2',
  '/portal/main.php',
);
const SUB_ROUTE_GEN = gen.constantFrom('', '/', '/orders', '/orders/42', '/sub/page.html');
const QUERY_GEN = gen.constantFrom('', '?tab=paid', '?page=2&sort=asc');
const HASH_GEN = gen.constantFrom('', '#/active', '#/completed', '#top');

function expectedRootPath(basePath: string): string {
  if (/\.(?:html|htm|xhtml|php|jsp|asp|aspx)$/i.test(basePath) && !basePath.endsWith('/')) {
    return basePath;
  }
  return basePath;
}

function expectedSubRoutePath(basePath: string, subRoute: string): string {
  if (!subRoute || subRoute === '/') return expectedRootPath(basePath);
  const noSlash = basePath.replace(/\/+$/, '');
  const isFile = !basePath.endsWith('/') && /\.(?:html|htm|xhtml|php|jsp|asp|aspx)$/i.test(noSlash.slice(noSlash.lastIndexOf('/') + 1));
  const dir = isFile ? noSlash.slice(0, noSlash.lastIndexOf('/')) : noSlash;
  return `${dir}${subRoute}`;
}

void describe('PBT — Same-origin subpath environment base_url preservation and prefix rebasing', () => {
  propTest(
    'P1: Prefix boundary strictness — /examples/react NEVER matches /examples/react-redux/dist or sibling prefixes',
    property(
      SCHEME_GEN,
      HOST_GEN,
      gen.constantFrom(
        ['/examples/react', '/examples/react-redux/dist'],
        ['/examples/react/', '/examples/react-redux/dist/'],
        ['/app', '/app-v2/'],
        ['/app', '/apple/index.html'],
        ['/v1', '/v10/dashboard'],
      ),
      QUERY_GEN,
      HASH_GEN,
      (scheme, host, [fromPrefix, siblingPath], query, hash) => {
        const origin = `${scheme}://${host}`;
        const fromBase = `${origin}${fromPrefix}`;
        const targetBase = `${origin}/examples/vue/dist/`;
        const siblingUrl = `${origin}${siblingPath}${query}${hash}`;
        const siblingBare = `${host}${siblingPath}${query}${hash}`;

        assert.equal(ir.absolute_url(siblingUrl, targetBase, [fromBase]), siblingUrl);
        assert.equal(ir.normalize_case_url(siblingUrl, fromBase), siblingUrl);
        assert.equal(ir.normalize_url_assertion(siblingUrl, fromBase), siblingUrl);
        assert.equal(ir.normalize_url_assertion(siblingBare, fromBase), siblingBare);
        assert.equal(ir.rebase_expected_url(siblingUrl, targetBase, [fromBase]), siblingUrl);
        assert.equal(ir.rebase_expected_url(siblingBare, targetBase, [fromBase]), siblingBare);
        assert.equal(ir.rebase_expected_url(`${siblingPath}${query}${hash}`, targetBase, [fromBase]), `${siblingPath}${query}${hash}`);
      },
    ).withOptions({ maxRuns: 40 }),
  );

  propTest(
    'P2: Idempotency & round-trip across cross-origin, same-origin subpath, no-trailing-slash, version-dot dirs, and .html/.php file bases',
    property(
      SCHEME_GEN,
      SCHEME_GEN,
      HOST_GEN,
      HOST_GEN,
      SUBPATH_BASE_GEN,
      SUBPATH_BASE_GEN,
      SUB_ROUTE_GEN,
      QUERY_GEN,
      HASH_GEN,
      (schemeA, schemeB, hostA, hostB, pathA, pathB, subRoute, query, hash) => {
        const baseA = `${schemeA}://${hostA}${pathA}`;
        const baseB = `${schemeB}://${hostB}${pathB}`;
        const srcPath = expectedSubRoutePath(pathA, subRoute);
        const dstPath = expectedSubRoutePath(pathB, subRoute);
        const fullA = `${schemeA}://${hostA}${srcPath}${query}${hash}`;
        const expectedB = `${schemeB}://${hostB}${dstPath}${query}${hash}`;

        const norm = ir.normalize_case_url(fullA, baseA);
        assert.equal(norm, `${subRoute || '/'}${query}${hash}`);
        assert.equal(ir.normalize_case_url(norm, baseA), norm, 'normalize_case_url must be idempotent');

        const rebased = ir.absolute_url(fullA, baseB, [baseA, baseB]);
        const sameNormalizedTarget = schemeA === schemeB
          && hostA === hostB
          && pathA.replace(/\/+$/, '') === pathB.replace(/\/+$/, '');
        const expectedRebased = sameNormalizedTarget ? fullA : expectedB;
        assert.equal(rebased, expectedRebased, `expected ${fullA} -> ${expectedRebased}`);
        assert.equal(ir.absolute_url(rebased, baseB, [baseA, baseB]), expectedRebased, 'absolute_url must be idempotent');

        const fromRel = ir.absolute_url(`${srcPath}${query}${hash}`, baseB, [baseA, baseB]);
        const expectedRelRebased = sameNormalizedTarget ? `${schemeB}://${hostB}${srcPath}${query}${hash}` : expectedB;
        assert.equal(fromRel, expectedRelRebased, 'relative URL carrying recorded subpath must rebase cleanly');

        const fromNorm = ir.absolute_url(norm, baseB, [baseA, baseB]);
        assert.equal(fromNorm, expectedB, 'normalized relative URL must resolve cleanly on target base');

        const rebasedAssert = ir.rebase_expected_url(fullA, baseB, [baseA, baseB]);
        assert.equal(rebasedAssert, expectedRebased, 'rebase_expected_url must match absolute_url for full URLs');

        const bareA = `${hostA}${srcPath}${query}${hash}`;
        const bareB = `${hostB}${dstPath}${query}${hash}`;
        const expectedBare = sameNormalizedTarget ? bareA : bareB;
        assert.equal(ir.rebase_expected_url(bareA, baseB, [baseA, baseB]), expectedBare, 'bare authority+path assertion must rebase');
      },
    ).withOptions({ maxRuns: 100 }),
  );

  propTest(
    'P3: Self-target preservation and nested prefix precedence prevent double-prefixing',
    property(
      SCHEME_GEN,
      HOST_GEN,
      gen.constantFrom('/examples/vue/dist/', '/examples/react-redux/dist', '/examples/polymer/index.html'),
      QUERY_GEN,
      HASH_GEN,
      (scheme, host, targetPath, query, hash) => {
        const origin = `${scheme}://${host}`;
        const parentBase = `${origin}/examples`;
        const envA = `${origin}/examples/react/dist/`;
        const envB = `${origin}${targetPath}`;
        const rebase = [parentBase, envA, envB];
        const targetUrl = `${envB}${query}${hash}`;

        assert.equal(ir.absolute_url(targetUrl, envB, rebase), targetUrl, 'self-target absolute URL must not double-prefix');
        assert.equal(ir.absolute_url(`${targetPath}${query}${hash}`, envB, rebase), targetUrl, 'self-target relative URL must not double-prefix');
        assert.equal(ir.rebase_expected_url(targetUrl, envB, rebase), targetUrl, 'self-target expected URL must stay unchanged');
        assert.equal(ir.rebase_expected_url(`${targetPath}${query}${hash}`, envB, rebase), `${targetPath}${query}${hash}`);
        assert.equal(ir.rebase_expected_url(`${host}${targetPath}${query}${hash}`, envB, rebase), `${host}${targetPath}${query}${hash}`);
      },
    ).withOptions({ maxRuns: 40 }),
  );

  propTest(
    'P4: Third-party origins and unrelated same-origin paths are never hijacked',
    property(
      SCHEME_GEN,
      HOST_GEN,
      SUBPATH_BASE_GEN,
      SUBPATH_BASE_GEN,
      gen.constantFrom('/static/logo.png', '/api/health', '/cdn/bundle.js'),
      QUERY_GEN,
      (scheme, host, pathA, pathB, unrelatedPath, query) => {
        const origin = `${scheme}://${host}`;
        const baseA = `${origin}${pathA}`;
        const baseB = `${origin}${pathB}`;
        const sameOriginUnrelated = `${origin}${unrelatedPath}${query}`;
        const thirdParty = `https://thirdparty.example.org${pathA}${query}`;
        const rebase = [origin, baseA, baseB];

        assert.equal(ir.absolute_url(sameOriginUnrelated, baseB, rebase), sameOriginUnrelated);
        assert.equal(ir.absolute_url(thirdParty, baseB, rebase), thirdParty);
        assert.equal(ir.normalize_case_url(sameOriginUnrelated, baseA), sameOriginUnrelated);
        assert.equal(ir.normalize_case_url(thirdParty, baseA), thirdParty);
        assert.equal(ir.rebase_expected_url(sameOriginUnrelated, baseB, rebase), sameOriginUnrelated);
        assert.equal(ir.rebase_expected_url(thirdParty, baseB, rebase), thirdParty);
      },
    ).withOptions({ maxRuns: 40 }),
  );

  propTest(
    'P5: baseAddress enforces defensive boundaries and persists full subpath through SQLite while allowed_origins stays origin-only',
    property(
      SCHEME_GEN,
      HOST_GEN,
      SUBPATH_BASE_GEN,
      QUERY_GEN,
      HASH_GEN,
      async (scheme, host, subpath, query, hash) => {
        const origin = `${scheme}://${host}`;
        const rawInput = `${origin}${subpath}${query}${hash}`;
        const expectedBase = `${origin}${subpath}`;
        assert.equal(environments.baseAddress(rawInput), expectedBase);
        assert.equal(environments.baseAddress(`${origin}/`), origin);
        assert.equal(environments.baseAddress(origin), origin);

        // Negative / boundary rejections
        for (const bad of [
          `http://user:pass@${host}${subpath}`,
          `https://user@${host}${subpath}`,
          `https://@${host}${subpath}`,
          `ftp://${host}${subpath}`,
          `javascript:alert(1)`,
          `${scheme}://example.com:99999${subpath}`,
          `${scheme}://example.com:0${subpath}`,
          `${scheme}://example.com:abc${subpath}`,
          '/relative/only',
          '',
        ]) {
          assert.throws(() => environments.baseAddress(bad), `expected baseAddress to reject: ${bad}`);
        }

        // SQLite round-trip + metadata.start_url preservation + origin-only allowed_origins
        await withTempWorkspace((root: string) => {
          db.init(root);
          const pid = 'subpath-pbt';
          projects.createProject('子路径PBT', `${origin}/examples/react/dist/`, 'SPA', pid, root);
          // User adds a second env WITHOUT editing default env (which stays origin-only from createProject)
          projects.updateProject(pid, {
            environments: [
              { id: 'default', name: '默认环境', base_url: origin, is_default: true },
              { id: 'target', name: '目标环境', base_url: rawInput },
            ],
            active_environment_id: 'target',
          }, root);

          const view = projects.getProject(pid, { root });
          const envs = view.environments as Array<{ id: string; base_url: string }>;
          assert.equal(envs.find((e) => e.id === 'target')?.base_url, expectedBase);

          const cfg = projects.config(pid, root);
          const targetEnv = environments.environmentOf(cfg, 'target');
          const resolved = environments.withEnvironment(cfg, targetEnv);
          assert.equal(resolved.base_url, expectedBase);
          assert.deepEqual(resolved.allowed_origins, [origin]);
          const rebase = ir.rebase_origins(resolved);
          assert.ok(rebase?.includes(`${origin}/examples/react/dist/`), 'metadata.start_url subpath must be preserved in rebase_origins');
        });
      },
    ).withOptions({ maxRuns: 16 }),
  );
});
