// Review tooling reports missing inputs, failed plugins, invalid archives, and failed subprocesses honestly.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as codeReview from '../scripts/code-review.mjs';
import * as archiveExport from '../scripts/review_rules/archive-export.mjs';
import * as browserDashboard from '../scripts/review_rules/browser-dashboard.mjs';
import * as mockOnly from '../scripts/review_rules/mock-only.mjs';
import * as noFakeWiring from '../scripts/review_rules/no-fake-wiring.mjs';
import * as repository from '../scripts/review_rules/repository.mjs';
import * as userFlow from '../scripts/review_rules/user-flow.mjs';
import * as validateReview from '../scripts/validate-review.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-review-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-review-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function invokeReview(root, ...args) {
  const lines = [];
  const code = await codeReview.main(['--root', root, ...args], {
    write: (s) => lines.push(s),
  });
  return [code, JSON.parse(lines.join('\n'))];
}

test('without git or rg search remains scoped and preserves lines', () => {
  withTempDir((dir) => {
    const root = join(dir, 'source');
    mkdirSync(join(root, 'reports'), { recursive: true });
    mkdirSync(join(root, 'scripts/review_rules'), { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha  \nbeta\nalpha\n', 'utf8');
    writeFileSync(join(root, 'reports/capture.txt'), 'alpha-private', 'utf8');
    writeFileSync(join(root, '.env'), 'alpha-private', 'utf8');

    const result = codeReview.search(root, 'alpha', [], 1, { whichFn: () => null });
    assert.deepEqual(result, {
      engine: 'node',
      total: 2,
      matches: [{ path: 'one.mjs', line: 1, text: 'alpha  ' }],
    });
    assert.deepEqual(codeReview.inventory(root, ['*.mjs'], { whichFn: () => null }), ['one.mjs']);
  });
});

test('rg and node have same line results including hidden source', (t) => {
  const rg = codeReview.which('rg');
  if (!rg) {
    t.skip('rg is optional; fallback behavior is tested separately');
    return;
  }
  withTempDir((dir) => {
    const root = join(dir, 'source');
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha  \nbeta\nalpha\n', 'utf8');
    writeFileSync(join(root, '.github/ci.yml'), 'alpha\n', 'utf8');
    const actual = codeReview.search(root, 'alpha', [], 10, { whichFn: (n) => (n === 'rg' ? rg : null) });
    const expected = codeReview.search(root, 'alpha', [], 10, { whichFn: () => null });
    assert.deepEqual(actual.matches, expected.matches);
    assert.equal(actual.total, 3);
  });
});

test('no matches are valid but invalid pattern is failure', async () => {
  await withTempDirAsync(async (dir) => {
    const root = join(dir, 'source');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha\n', 'utf8');
    const [code0, res0] = await invokeReview(root, 'search', 'no-such-value');
    assert.equal(code0, 0);
    assert.equal(res0.total, 0);

    for (const whichFn of [() => null, codeReview.which]) {
      const out = [];
      const code = await codeReview.main(['--root', root, 'search', '['], {
        whichFn,
        write: (s) => out.push(s),
      });
      const parsed = JSON.parse(out.join('\n'));
      assert.equal(code, 2);
      assert.equal(parsed.ok, false);
    }
  });
});

test('view rejects escape, symlink, and invalid ranges', async () => {
  await withTempDirAsync(async (dir) => {
    const root = join(dir, 'source');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha\n', 'utf8');
    const priv = join(dir, 'private.txt');
    writeFileSync(priv, 'never-read', 'utf8');
    for (const name of ['../private.txt', priv]) {
      const [code, result] = await invokeReview(root, 'view', name);
      assert.equal(code, 2);
      assert.equal(JSON.stringify(result).includes('never-read'), false);
    }
    if (process.platform !== 'win32') {
      symlinkSync(priv, join(root, 'link.txt'));
      assert.equal((await invokeReview(root, 'view', 'link.txt'))[0], 2);
      assert.equal(codeReview.inventory(root, []).includes('link.txt'), false);
    }
    assert.equal((await invokeReview(root, 'view', 'one.mjs', '--start', '0'))[0], 2);
    assert.equal((await invokeReview(root, 'files', '--limit', '-1'))[0], 2);
    assert.equal((await invokeReview(root, 'view', 'absent.mjs'))[0], 2);
  });
});

test('module exception and invalid findings do not hide other rules', async () => {
  await withTempDirAsync(async (dir) => {
    const root = join(dir, 'source');
    const rules = join(root, 'scripts/review_rules');
    mkdirSync(rules, { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha\n', 'utf8');
    writeFileSync(join(rules, 'broken.mjs'), "export function run() { throw new Error('fixture-error'); }\n", 'utf8');
    writeFileSync(join(rules, 'malformed.mjs'), "export function run() { return [{ severity: 'error' }]; }\n", 'utf8');
    writeFileSync(
      join(rules, 'good.mjs'),
      "export function run() {\n  console.log('diagnostic must not corrupt JSON');\n"
      + "  return [{ rule: 'good', severity: 'error', path: 'one.mjs', line: 1, message: 'fixture finding' }];\n}\n",
      'utf8',
    );
    const [code, result] = await invokeReview(root, 'check');
    assert.equal(code, 2);
    assert.deepEqual(result.rule_errors.map((e) => e.rule), ['broken', 'malformed']);
    assert.equal(result.findings.length, 1);
    assert.equal(result.ok, false);
    assert.equal((await invokeReview(root, 'check', '--rule', 'good'))[0], 1);
    assert.equal((await invokeReview(root, 'check', '--rule', 'missing'))[0], 2);
  });
});

test('process.exit is a rule failure and warning is not', async () => {
  await withTempDirAsync(async (dir) => {
    const root = join(dir, 'source');
    const rules = join(root, 'scripts/review_rules');
    mkdirSync(rules, { recursive: true });
    writeFileSync(join(root, 'one.mjs'), 'alpha\n', 'utf8');
    writeFileSync(join(rules, 'exit.mjs'), 'process.exit(0);\n', 'utf8');
    writeFileSync(
      join(rules, 'warning.mjs'),
      "export function run() { return [{ rule: 'warning', severity: 'warning', path: 'one.mjs', line: 1, message: 'note' }]; }\n",
      'utf8',
    );
    assert.equal((await invokeReview(root, 'check', '--rule', 'exit'))[0], 2);
    assert.equal((await invokeReview(root, 'check', '--rule', 'warning'))[0], 0);
  });
});

test('repository rule checks JS imports, versions, CI workflows, suites, and Python absence', () => {
  withTempDir((root) => {
    const write = (rel, src) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, src, 'utf8');
    };
    write('package.json', JSON.stringify({
      version: '1.2.3',
      exports: { '.': './plugin/index.mjs' },
      dependencies: { undici: '8.14.1' },
    }));
    write('package-lock.json', JSON.stringify({
      version: '1.2.3',
      packages: { '': { version: '1.2.3' } },
    }));
    write('plugin/index.mjs', "import { value } from './support.mjs';\n");
    write('plugin/support.mjs', 'export const value = 1;\n');
    write('skills/autoskill/app/autoskill/service.mjs', "import { val } from './support.mjs';\n");
    write('skills/autoskill/app/autoskill/support.mjs', 'export const val = 1;\n');
    write('.github/workflows/lint.yml', 'run: node --test tests/contract.test.mjs\n');
    write('tests/contract.test.mjs', '// Contract fixture.\n');

    assert.deepEqual(repository.run(root), []);

    unlinkSync(join(root, 'plugin/support.mjs'));
    unlinkSync(join(root, 'skills/autoskill/app/autoskill/support.mjs'));
    write('package.json', JSON.stringify({
      version: '9.9.9',
      exports: { '.': './plugin/index.mjs' },
      dependencies: { undici: '^8.14.1' },
    }));
    const findings = repository.run(root);
    assert.deepEqual(
      new Set(findings.map((f) => f.path)),
      new Set(['plugin/index.mjs', 'skills/autoskill/app/autoskill/service.mjs', 'package-lock.json', 'package.json']),
    );
    assert.ok(findings.every((f) => f.line >= 1));

    // Restore clean files and test missing CI reference & Python stray file detection.
    write('package.json', JSON.stringify({ version: '1.2.3', exports: { '.': './plugin/index.mjs' }, dependencies: { undici: '8.14.1' } }));
    write('plugin/support.mjs', 'export const value = 1;\n');
    write('skills/autoskill/app/autoskill/support.mjs', 'export const val = 1;\n');
    unlinkSync(join(root, 'tests/contract.test.mjs'));
    write('scripts/validate-review.mjs', "export const NODE_SUITES = {\n  workflow: ['tests/missing.test.mjs']\n};\n");
    write('.github/workflows/lint.yml', 'run: node scripts/validate-review.mjs --suite workflow --suite nonexistent\n');
    write('scripts/stray.py', 'print(1)\n');
    const ciFindings = repository.run(root);
    assert.ok(ciFindings.some((f) => f.message.includes('tests/missing.test.mjs')));
    assert.ok(ciFindings.some((f) => f.message.includes('nonexistent')));
    assert.ok(ciFindings.some((f) => f.path === 'scripts/stray.py'));
  });
});

test('archive-export rule catches truncating writes to returned receipt path and passes real repo', () => {
  assert.deepEqual(archiveExport.run(ROOT), []);
  withTempDir((root) => {
    const file = join(root, archiveExport.SOURCE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [
      'export function packFull(out) {',
      '  const delivered = resolvePath(out);',
      '  const selected = delivered;',
      '  writeFileSync(selected, "zip");',
      '  return { file: String(delivered) };',
      '}',
    ].join('\n'), 'utf8');
    assert.deepEqual(archiveExport.run(root).map((f) => f.line), [4]);

    writeFileSync(file, [
      'export function pack(out) {',
      '  const final = resolvePath(out);',
      '  const staging = `${final}.tmp`;',
      '  writeFileSync(staging, "zip");',
      '  atomicWrite(final, "zip");',
      '  return { path: final };',
      '}',
    ].join('\n'), 'utf8');
    assert.deepEqual(archiveExport.run(root), []);
  });
});

test('browser-dashboard rule detects missing imports and entry assets', () => {
  assert.deepEqual(browserDashboard.run(ROOT), []);
  withTempDir((root) => {
    const ui = join(root, 'skills/autoskill/app/ui');
    mkdirSync(join(ui, 'js/pages'), { recursive: true });
    writeFileSync(join(ui, 'index.html'), '<script type="module" src="/js/main.js"></script>', 'utf8');
    writeFileSync(join(ui, 'js/main.js'), "import { render } from './pages/example.js';\n", 'utf8');
    writeFileSync(
      join(ui, 'js/pages/example.js'),
      "// import './missing.js';\nconst s = \"import './absent.js';\";\nexport const render = () => {};\n",
      'utf8',
    );
    assert.deepEqual(browserDashboard.run(root), []);

    writeFileSync(join(ui, 'js/pages/example.js'), "const render = () => import('./missing.js');\n", 'utf8');
    const dynFindings = browserDashboard.run(root);
    assert.equal(dynFindings.length, 1);
    assert.equal(dynFindings[0].line, 1);
    assert.ok(dynFindings[0].message.includes('./missing.js'));

    writeFileSync(join(ui, 'js/pages/example.js'), 'export const render = () => {};\n', 'utf8');
    writeFileSync(join(ui, 'js/main.js'), "import '/js/pages/example.js';\n", 'utf8');
    writeFileSync(join(ui, 'index.html'), '<script type="module" src="/js/main.js"></script><link rel="stylesheet" href="/css/missing.css">', 'utf8');
    const badFindings = browserDashboard.run(root);
    assert.equal(badFindings.length, 2);
    assert.ok(badFindings.every((f) => f.severity === 'error' && f.line > 0));
  });
});

test('user-flow rule catches read-only status entries reaching mutations', () => {
  assert.deepEqual(userFlow.run(ROOT), []);
  withTempDir((root) => {
    const pkg = join(root, userFlow.PACKAGE);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'plan.mjs'), "import { inspect as inspectTask } from './helpers.mjs';\nexport function show() { return inspectTask(); }\n", 'utf8');
    writeFileSync(join(pkg, 'helpers.mjs'), "import { enqueue as commit } from './runner.mjs';\nexport function inspect() { return commit({}); }\n", 'utf8');
    const findings = userFlow.run(root);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].path, 'skills/autoskill/app/autoskill/helpers.mjs');
    assert.equal(findings[0].line, 2);
    assert.ok(findings[0].message.includes('autoskill.runner.enqueue'));

    rmSync(pkg, { recursive: true, force: true });
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, 'task-reports.mjs'),
      'export function get(id) { return helper(id); }\nfunction helper(id) { return renderReport(id); }\nfunction renderReport(id) { return id; }\n',
      'utf8',
    );
    assert.deepEqual(userFlow.run(root).map((f) => f.rule), ['user_flow.read_only_status']);
  });
});

test('validate-review runs selected tests outside checkout and handles skips, timeouts, and annotations', async () => {
  await withTempDirAsync(async (dir) => {
    const root = join(dir, 'source with spaces');
    mkdirSync(join(root, 'tests'), { recursive: true });
    const output = join(dir, 'outside-output');

    writeFileSync(join(root, 'tests/failed.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('fail', () => { assert.equal(1, 2); });\n", 'utf8');
    writeFileSync(join(root, 'tests/ok.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => { assert.ok(true); });\n", 'utf8');

    const commands = validateReview.buildCommands(root, [], ['tests/failed.test.mjs', 'tests/ok.test.mjs'], { node: process.execPath });
    const result = await validateReview.runCommands(root, commands, output, 15);
    assert.equal(result.results[0].exit_code, 1);
    assert.equal(result.ok, false);
    assert.ok(existsSync(join(output, 'summary.json')));

    // Output directory must not be reused when non-empty.
    await assert.rejects(() => validateReview.runCommands(root, commands, output, 15));

    // Skipped test visibility + fail-on-skip
    const skipOut = join(dir, 'skip-output');
    writeFileSync(join(root, 'tests/skipped.test.mjs'), "import test from 'node:test'; test.skip('SDK absent', () => {});\n", 'utf8');
    const skipCmds = validateReview.buildCommands(root, [], ['tests/skipped.test.mjs'], { node: process.execPath });
    const prevGh = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = 'true';
    const logged = [];
    try {
      const skipRes = await validateReview.runCommands(root, skipCmds, skipOut, 15, {
        failOnSkip: true,
        showLogs: true,
        write: (s) => logged.push(s),
      });
      assert.equal(skipRes.results[0].exit_code, 0);
      assert.equal(skipRes.results[0].skipped, 1);
      assert.equal(skipRes.results[0].coverage_ok, false);
      assert.equal(skipRes.ok, false);
      assert.ok(logged.some((l) => l.startsWith('::error::') && l.includes('跳过 1')));
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prevGh;
    }

    // Missing tool, timeout, and exit code preservation
    const errOut = join(dir, 'err-output');
    const miscCmds = [
      { name: 'missing', argv: [], error: 'not installed' },
      { name: 'timeout', argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] },
      { name: 'exit-seven', argv: [process.execPath, '-e', 'process.exit(7)'] },
    ];
    const miscRes = await validateReview.runCommands(root, miscCmds, errOut, 1.2);
    assert.deepEqual(miscRes.results.map((r) => r.exit_code), [127, 124, 7]);
    assert.equal(miscRes.exit_code, 127);

    // No implicit install & isolated validation environment
    const missingBiome = validateReview.buildCommands(root, ['biome'], [], { whichFn: () => null })[0];
    assert.ok(missingBiome.error);
    assert.deepEqual(missingBiome.argv, []);

    const prevWs = process.env.AUTOSKILL_WORKSPACE;
    const prevSess = process.env.AUTOSKILL_SESSION;
    process.env.AUTOSKILL_WORKSPACE = '/do-not-read';
    process.env.AUTOSKILL_SESSION = 'private-session';
    try {
      const env = validateReview.validationEnvironment(join(dir, 'iso'));
      assert.equal(env.AUTOSKILL_WORKSPACE, join(dir, 'iso', 'workspace'));
      assert.equal(Object.hasOwn(env, 'AUTOSKILL_SESSION'), false);
    } finally {
      if (prevWs === undefined) delete process.env.AUTOSKILL_WORKSPACE;
      else process.env.AUTOSKILL_WORKSPACE = prevWs;
      if (prevSess === undefined) delete process.env.AUTOSKILL_SESSION;
      else process.env.AUTOSKILL_SESSION = prevSess;
    }

    const cliOut = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts/validate-review.mjs'), '--root', root, '--output-dir', join(dir, 'empty-sel')],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliOut.status, 2);
    assert.equal(JSON.parse(cliOut.stdout).ok, false);
  });
});

test('mock-only rule passes repository and rejects non-mock domains, non-loopback IPs, and non-mock credentials', () => {
  assert.deepEqual(mockOnly.run(ROOT), []);

  withTempDir((root) => {
    const okFile = join(root, 'clean.mjs');
    writeFileSync(okFile, [
      "const localUrl = 'http://127.0.0.1:8787/api';",
      "const mockSite = 'https://portal.example.invalid/login';",
      "const creds = { username: 'mock_user', password: 'MockPass!001' };",
      "const hdr = 'Bearer mock-token-001';",
      "const mail = 'mock_user@example.test';",
      'export { localUrl, mockSite, creds, hdr, mail };',
    ].join('\n') + '\n', 'utf8');
    assert.deepEqual(mockOnly.run(root), []);

    const badDomain = ['https://www', 'external-target', 'com/app'].join('.');
    const badBare = ['api', 'real-vendor', 'io'].join('.');
    const badIp = [172, 16, 141, 30].join('.');
    const badMail = ['alice@', 'example', '.com'].join('');
    const badInline = ['https://', 'realuser:realpass', '@portal.example.test'].join('');
    const badPassProp = ['password', ": 'RealPass99'"].join('');
    const badSecretCall = ["setSecret('K', '", 'RealSecret99', "')"].join('');
    const badBearer = ["'Bearer ", 'real-bearer-999', "'"].join('');

    writeFileSync(join(root, 'dirty.mjs'), [
      `const a = '${badDomain}';`,
      `const b = '${badBare}';`,
      `const c = 'http://127.0.0.1:8080'; // ip=${badIp}`,
      `const d = '${badMail}';`,
      `const e = '${badInline}';`,
      `const f = { ${badPassProp} };`,
      `${badSecretCall};`,
      `const g = ${badBearer};`,
    ].join('\n') + '\n', 'utf8');

    const findings = mockOnly.run(root);
    assert.ok(findings.some((f) => f.message.includes('禁止非 Mock 域名')));
    assert.ok(findings.some((f) => f.message.includes('非 Mock 裸域名')));
    assert.ok(findings.some((f) => f.message.includes('非回环 IPv4')));
    assert.ok(findings.some((f) => f.message.includes('邮箱必须使用 mock')));
    assert.ok(findings.some((f) => f.message.includes('URL 内嵌账号密码')));
    assert.ok(findings.some((f) => f.message.includes('password 字面量')));
    assert.ok(findings.some((f) => f.message.includes('setSecret 字面量')));
    assert.ok(findings.some((f) => f.message.includes('Bearer Token 字面量')));
  });
});

test('no-fake-wiring rule rejects test-only orphan production modules and unimplemented IR assertions/actions', async () => {
  const loaded = await codeReview.check(ROOT, ['no-fake-wiring']);
  assert.deepEqual(loaded.rules, ['no-fake-wiring']);
  assert.deepEqual(loaded.rule_errors, []);

  withTempDir((root) => {
    const write = (rel, src) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, src, 'utf8');
    };

    write('skills/autoskill/app/autoskill/main.mjs', "import { buildPlan } from './plan.mjs';\nexport { buildPlan };\n");
    write('skills/autoskill/app/autoskill/plan.mjs', "// import './fake-feature.mjs';\nexport function buildPlan() { return []; }\n");
    write('skills/autoskill/app/autoskill/fake-feature.mjs', 'export function fakeHelper() { return 42; }\n');
    write('tests/fake.test.mjs', "import { fakeHelper } from '../skills/autoskill/app/autoskill/fake-feature.mjs';\nfakeHelper();\n");

    const orphanFindings = noFakeWiring.run(root);
    assert.equal(orphanFindings.length, 1);
    assert.equal(orphanFindings[0].rule, 'no-fake-wiring');
    assert.equal(orphanFindings[0].severity, 'error');
    assert.equal(orphanFindings[0].path, 'skills/autoskill/app/autoskill/fake-feature.mjs');
    assert.ok(orphanFindings[0].message.includes('生产模块未接入任何主流程'));

    // Wiring into plan.mjs clears the orphan finding.
    write(
      'skills/autoskill/app/autoskill/plan.mjs',
      "import { fakeHelper } from './fake-feature.mjs';\nexport function buildPlan() { return [fakeHelper()]; }\n",
    );
    assert.deepEqual(noFakeWiring.run(root), []);

    // Direct wiring from main.mjs also satisfies production reachability.
    write('skills/autoskill/app/autoskill/plan.mjs', 'export function buildPlan() { return []; }\n');
    write(
      'skills/autoskill/app/autoskill/main.mjs',
      "import { buildPlan } from './plan.mjs';\nimport { fakeHelper } from './fake-feature.mjs';\nexport { buildPlan, fakeHelper };\n",
    );
    assert.deepEqual(noFakeWiring.run(root), []);
  });

  withTempDir((root) => {
    const write = (rel, src) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, src, 'utf8');
    };

    write(
      'skills/autoskill/app/autoskill/main.mjs',
      "import './replay/ir.mjs';\nimport './replay/ui.mjs';\nimport './replay/codegen.mjs';\n",
    );
    write('skills/autoskill/app/autoskill/replay/ir.mjs', [
      'export const ACTIONS = {',
      "  goto: [false, ['url']],",
      "  tab_new: [false, ['tab', 'url']],",
      '};',
      'export const ASSERTIONS = {',
      '  visible: [true, []],',
      "  text: [true, ['expected']],",
      '  ghost_assert: [true, []],',
      '};',
      '',
    ].join('\n'));
    write('skills/autoskill/app/autoskill/replay/ui.mjs', [
      'export async function evaluate(driver, step) {',
      "  // 'ghost_assert' in a comment must not count",
      "  if (step.assertion === 'visible') return [true, true];",
      '  return [true, driver];',
      '}',
      'export async function perform(driver, step) {',
      "  if (step.action.startsWith('tab_')) return false;",
      "  if (step.action === 'goto') return Boolean(driver);",
      '  return false;',
      '}',
      '',
    ].join('\n'));
    write('skills/autoskill/app/autoskill/replay/codegen.mjs', [
      'export function sharedSupport() {',
      '  return `',
      '    async function evaluateAssertion(driver, step) {',
      "      if (step.assertion === 'visible') return [true, true];",
      '      return [true, driver];',
      '    }',
      '    async function performAction(driver, step) {',
      "      if (step.action.startsWith('tab_')) return false;",
      "      if (step.action === 'goto') return Boolean(driver);",
      '      return false;',
      '    }',
      '  `;',
      '}',
      '',
    ].join('\n'));

    const bothMissing = noFakeWiring.run(root);
    assert.equal(bothMissing.length, 2);
    assert.ok(bothMissing.every((f) => f.rule === 'no-fake-wiring' && f.severity === 'error'));
    assert.ok(bothMissing.some((f) => f.path.endsWith('replay/ui.mjs') && f.message.includes('ghost_assert')));
    assert.ok(bothMissing.some((f) => f.path.endsWith('replay/codegen.mjs') && f.message.includes('ghost_assert')));

    // Implementing only replay/ui.mjs still catches replay/codegen.mjs.
    write('skills/autoskill/app/autoskill/replay/ui.mjs', [
      'export async function evaluate(driver, step) {',
      "  if (step.assertion === 'visible') return [true, true];",
      "  if (step.assertion === 'ghost_assert') return [true, true];",
      '  return [true, driver];',
      '}',
      'export async function perform(driver, step) {',
      "  if (step.action.startsWith('tab_')) return false;",
      "  if (step.action === 'goto') return Boolean(driver);",
      '  return false;',
      '}',
      '',
    ].join('\n'));
    const cgStillMissing = noFakeWiring.run(root);
    assert.equal(cgStillMissing.length, 1);
    assert.ok(cgStillMissing[0].path.endsWith('replay/codegen.mjs'));

    // Closing all three ends (ir + ui + codegen) passes cleanly.
    write('skills/autoskill/app/autoskill/replay/codegen.mjs', [
      'export function sharedSupport() {',
      '  return `',
      '    async function evaluateAssertion(driver, step) {',
      "      if (step.assertion === 'visible') return [true, true];",
      "      if (step.assertion === 'ghost_assert') return [true, true];",
      '      return [true, driver];',
      '    }',
      '    async function performAction(driver, step) {',
      "      if (step.action.startsWith('tab_')) return false;",
      "      if (step.action === 'goto') return Boolean(driver);",
      '      return false;',
      '    }',
      '  `;',
      '}',
      '',
    ].join('\n'));
    assert.deepEqual(noFakeWiring.run(root), []);

    // Adding an unimplemented IR action is also caught until wired in both ui.mjs and codegen.mjs.
    write('skills/autoskill/app/autoskill/replay/ir.mjs', [
      'export const ACTIONS = {',
      "  goto: [false, ['url']],",
      '  ghost_action: [true, []],',
      '};',
      'export const ASSERTIONS = {',
      '  visible: [true, []],',
      "  text: [true, ['expected']],",
      '  ghost_assert: [true, []],',
      '};',
      '',
    ].join('\n'));
    const actionMissing = noFakeWiring.run(root);
    assert.equal(actionMissing.length, 2);
    assert.ok(actionMissing.every((f) => f.message.includes('ghost_action')));
  });
});
