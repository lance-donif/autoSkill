// Project conventions a general linter cannot see. Built-in Node APIs only, so it runs anywhere.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as compactNavigation from '../scripts/review_rules/compact-navigation.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'skills/autoskill/app');
const UI = join(APP, 'ui');

const COLOUR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
const CSS_VALUE = /:\s*([^;{}]+)[;}]/g;
const CJK = /[\u4e00-\u9fff]/;
const LOCATOR = { by: 'css', value: '#a' };
const SAMPLE = {
  url: '/x',
  tab: 't1',
  active: 't1',
  tabs: { active: 't1', opened: [], closed: [] },
  value: 'v',
  key: 'Enter',
  image: [LOCATOR],
  files: ['/tmp/demo.txt'],
  response: 'accept',
  expected: 1,
  attribute: 'class',
  summary_target: '#total',
  expression: '10 + 20',
};

function read(filePath) {
  return readFileSync(filePath, 'utf8');
}

function walk(dir, predicate) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === 'vendor') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walk(full, predicate));
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function sample(kind, table, key) {
  const [needsTarget, required] = table[kind];
  const step = { [key]: kind };
  for (const field of required) {
    step[field] = SAMPLE[field];
  }
  if (needsTarget) {
    step.locators = [LOCATOR];
  }
  return step;
}

test('colours are defined in tokens.css only', () => {
  for (const sheet of walk(join(UI, 'css'), (p) => p.endsWith('.css'))) {
    if (sheet.endsWith('tokens.css')) continue;
    const found = [];
    for (const match of read(sheet).matchAll(CSS_VALUE)) {
      if (COLOUR.test(match[1])) found.push(match[1].trim());
    }
    assert.deepEqual(found, [], `${sheet}: use a var(--token) from tokens.css instead of a colour literal`);
  }
  for (const script of walk(join(UI, 'js'), (p) => p.endsWith('.js'))) {
    assert.equal(/['"]#[0-9a-fA-F]{3,8}['"]|\brgba?\(/.test(read(script)), false, `${script}: colour literal`);
  }
});

test('every css variable in use is defined in tokens.css', () => {
  const defined = new Set();
  for (const match of read(join(UI, 'css/tokens.css')).matchAll(/(--[a-z0-9-]+)\s*:/g)) {
    defined.add(match[1]);
  }
  const files = [
    ...walk(join(UI, 'css'), (p) => p.endsWith('.css')),
    ...walk(join(UI, 'js'), (p) => p.endsWith('.js')),
  ];
  for (const file of files) {
    const unknown = [];
    for (const match of read(file).matchAll(/var\((--[a-z0-9-]+)/g)) {
      if (!defined.has(match[1])) unknown.push(match[1]);
    }
    assert.deepEqual(unknown, [], `${file} uses tokens that tokens.css does not define`);
  }
});

test('every step kind is named and reaches both exported scripts', () => {
  const actions = [];
  const assertions = [];
  for (const [table, names, key, bucket] of [
    [ir.ACTIONS, ir.ACTION_NAMES, 'action', actions],
    [ir.ASSERTIONS, ir.ASSERTION_NAMES, 'assertion', assertions],
  ]) {
    for (const kind of Object.keys(table)) {
      assert.ok(Object.hasOwn(names, kind), `Missing name for ${kind}`);
      const step = sample(kind, table, key);
      assert.ok(ir.describe(step), `Empty description for ${kind}`);
      for (const build of [codegen.pwStep, codegen.seStep]) {
        const snippet = build(step);
        // Validate syntax inside an async function context.
        new Function(`return async function _check(page, driver, tabs, TIMEOUT, BASE_URL, RAND) {\n${snippet}\n};`);
      }
      bucket.push(step);
    }
  }
  // Verify full generated scripts parse cleanly under `node --check`.
  const tmpDir = mkdtempSync(join(tmpdir(), 'autoskill-codegen-conv-'));
  try {
    const uiCase = {
      id: 'TC-CONV-001',
      title: '全步骤导出语法校验',
      kind: 'ui',
      extensions: {
        automation: {
          start_url: '/start',
          actions,
          assertions,
        },
      },
    };
    for (const engine of codegen.EXPORT_ENGINES) {
      const code = codegen.script([uiCase], 'https://example.test', engine);
      const out = join(tmpDir, `check_${engine}.mjs`);
      writeFileSync(out, code, 'utf8');
      const checked = spawnSync(process.execPath, ['--check', out], { encoding: 'utf8', windowsHide: true });
      assert.equal(checked.status, 0, `${engine} generated script failed syntax check: ${checked.stderr}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('every CLI command is documented for the agent and check choices match ir.ASSERTIONS', () => {
  const cliOptions = JSON.parse(read(join(APP, 'autoskill/cli-options.json')));
  const checkCmd = cliOptions.find((item) => item.name === 'check');
  const kindOpt = checkCmd.options.find(([flags]) => flags[0] === 'kind');
  assert.deepEqual([...kindOpt[1].choices].sort(), Object.keys(ir.ASSERTIONS).sort());
  const commands = [...new Set(cliOptions.map((item) => item.name.split(' ')[0]).filter(Boolean))];
  const docs = read(join(ROOT, 'skills/autoskill/SKILL.md')) + read(join(ROOT, 'skills/autoskill/references/commands.md'));
  const missing = commands.filter((name) => !docs.includes(`\`${name}`) && !docs.includes(`autoskill ${name}`));
  assert.deepEqual(missing, [], 'add these commands to SKILL.md or references/commands.md');
});

test('product rules are not reintroduced', () => {
  const scripts = walk(join(UI, 'js'), (p) => p.endsWith('.js')).map(read).join('');
  assert.equal(scripts.includes('approvals'), false);
  assert.equal(scripts.includes("type: 'password'"), false);
  assert.equal(read(join(APP, 'autoskill/replay/api.mjs')).includes('approvals'), false);
});

test('source files are clean text (LF, spaces only, trailing newline, no trailing whitespace)', () => {
  const exts = new Set(['.js', '.mjs', '.css', '.html']);
  for (const folder of [APP, join(ROOT, 'plugin'), join(ROOT, 'scripts'), join(ROOT, 'tests')]) {
    for (const file of walk(folder, (p) => exts.has(p.slice(p.lastIndexOf('.'))))) {
      const text = readFileSync(file, 'utf8');
      assert.equal(text.includes('\r'), false, `${file}: CRLF line endings`);
      assert.equal(text.includes('\t'), false, `${file}: tab character`);
      assert.equal(text.endsWith('\n'), true, `${file}: no final newline`);
      const badLines = [];
      for (const [idx, line] of text.split('\n').entries()) {
        if (line !== line.trimEnd()) badLines.push(idx + 1);
      }
      assert.deepEqual(badLines, [], `${file}: trailing spaces on lines ${badLines.join(',')}`);
    }
  }
});

test('code comments in skills/autoskill/app/autoskill are written in English', () => {
  const tokenRe = /\/\/([^\n]*)|\/\*([\s\S]*?)\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|(?<=[=(!,[{:;?&\n|^~+-]|return|throw|case)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[dgimsuvy]*/g;
  for (const file of walk(join(APP, 'autoskill'), (p) => p.endsWith('.mjs'))) {
    const src = read(file);
    for (const match of src.matchAll(tokenRe)) {
      const comment = match[1] ?? match[2];
      if (comment !== undefined) {
        const line = src.slice(0, match.index).split('\n').length;
        assert.equal(CJK.test(comment), false, `${relative(ROOT, file)}:${line}: comments must be written in English`);
      }
    }
  }
});

test('zero Python files or Python packaging files remain in repository', () => {
  for (const manifest of ['pyproject.toml', 'uv.lock', 'ruff.toml']) {
    assert.equal(existsSync(join(ROOT, manifest)), false, `Remove obsolete Python manifest ${manifest}`);
  }
  for (const folder of ['skills', 'scripts', 'tests']) {
    const pys = walk(join(ROOT, folder), (p) => p.endsWith('.py'));
    assert.deepEqual(pys, [], `Remove obsolete Python files: ${pys.join(', ')}`);
  }
});

test('todomvc example site matches upstream source-manifest.json and LICENSE', () => {
  const site = join(ROOT, 'skills/autoskill/examples/todomvc-site');
  const manifest = JSON.parse(readFileSync(join(site, 'source-manifest.json'), 'utf8'));
  const gitBlob = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
  const licensePath = join(site, 'LICENSE');
  assert.equal(existsSync(licensePath), true);
  assert.equal(gitBlob(readFileSync(licensePath)), manifest.license_blob);
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0);
  for (const entry of manifest.files) {
    const file = join(site, entry.file);
    assert.equal(existsSync(file), true, `Missing todomvc file: ${entry.file}`);
    assert.equal(gitBlob(readFileSync(file)), entry.source_blob, `Digest mismatch for todomvc/${entry.file}`);
  }
});

const COMPACT_CSS = `.side { height: 100vh; }
:root[data-embed="true"] .shell {
  grid-template: auto 1fr / minmax(0, 1fr);
}
:root[data-embed="true"] .side { height: auto; }
@media (max-width: 1100px) {
  .shell {
    grid-template: auto 1fr / minmax(0, 1fr);
  }
  .side { height: auto; /* min-height: 49px; */ }
  .side-panel { min-height: 49px; }
}
`;

test('compact navigation: live dashboard and pages entries have no unreserved rows', () => {
  const findings = compactNavigation.run(ROOT);
  assert.deepEqual(findings, [], findings.map((f) => `${f.path}:${f.line}: ${f.message}`).join('\n'));
});

test('compact navigation: unreserved rows point to their declarations', () => {
  const sheets = [['base.css', COMPACT_CSS]];
  assert.deepEqual(compactNavigation.unreservedRows(sheets), [['base.css', 3], ['base.css', 8]]);
  const scoped = '@media (max-width: 1100px) { .side { block-size: 3rem; } }';
  assert.deepEqual(compactNavigation.unreservedRows([...sheets, ['phone.css', scoped]]), [['base.css', 3]]);
  for (const invalid of ['0px', 'auto', 'min-content']) {
    assert.deepEqual(
      compactNavigation.unreservedRows([...sheets, ['override.css', `.side { min-height: ${invalid}; }`]]),
      [['base.css', 3], ['base.css', 8]],
    );
  }
});

test('compact navigation: explicit side sizes and reserved grid tracks pass', () => {
  const sources = [
    COMPACT_CSS + '.side { min-block-size: calc(2rem + 1px); }',
    COMPACT_CSS + '#side { height: 49px; }',
    COMPACT_CSS.replaceAll('auto 1fr /', 'minmax(3rem, auto) 1fr /'),
    COMPACT_CSS.replaceAll('auto 1fr /', '49px 1fr /'),
  ];
  for (const source of sources) {
    assert.deepEqual(compactNavigation.unreservedRows([['base.css', source]]), []);
  }
});

test('compact navigation: matching ancestors, specificity, order and important', () => {
  const sheets = [['base.css', COMPACT_CSS]];
  const bad = [['base.css', 3], ['base.css', 8]];
  const cases = [
    ['#app > #side { min-block-size: 49px; }', []],
    ['aside.side { min-block-size: 49px; }', []],
    ['.side { min-block-size: 49px !important; }', []],
    ['#app > aside.side:empty { min-block-size: 49px; }', []],
    ['aside.side { min-height: 49px; } .side { min-height: 0; }', []],
    ['.side { min-height: 49px !important; } #side { min-height: 0; }', []],
    ['#other > #side { min-height: 49px; } div.side { min-height: 49px; }', bad],
    ['.side { min-height: 49px; } .side { min-height: 0; }', bad],
    ['.side { min-height: 0 !important; } #app > #side { min-height: 49px; }', bad],
  ];
  for (const [css, expected] of cases) {
    assert.deepEqual(compactNavigation.unreservedRows([...sheets, ['overrides.css', css]]), expected);
  }
});

test('compact navigation: only entries with an empty navigation slot require CSS reservation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-compact-nav-'));
  try {
    const ui = join(dir, compactNavigation.UI);
    mkdirSync(ui, { recursive: true });
    const stylesheet = join(ui, 'shell.css');
    writeFileSync(stylesheet, COMPACT_CSS, 'utf8');
    const html = '<link rel="stylesheet" href="/shell.css"><div id="app" class="shell"><aside id="side" class="side"><button>Menu</button></aside></div>';
    writeFileSync(join(ui, 'index.html'), html, 'utf8');
    assert.deepEqual(compactNavigation.run(dir), []);

    const preview = join(dir, 'preview');
    mkdirSync(preview, { recursive: true });
    const entry = join(preview, 'cases.html');
    const relCss = relative(dir, stylesheet).replaceAll('\\', '/');
    const empty = html.replace('href="/shell.css"', `href="../${relCss}"`).replace('<button>Menu</button>', '<!-- nav -->');
    writeFileSync(entry, empty, 'utf8');
    assert.deepEqual(compactNavigation.run(dir).map((f) => [f.path, f.line]), [[relCss, 3], [relCss, 8]]);

    writeFileSync(join(preview, 'override.css'), '.side { min-height: 49px; }', 'utf8');
    writeFileSync(entry, empty + '<link rel="stylesheet" href="override.css">', 'utf8');
    assert.deepEqual(compactNavigation.run(dir), []);

    writeFileSync(entry, empty + '<link rel="stylesheet" href="override.css" media="print">', 'utf8');
    assert.deepEqual(compactNavigation.run(dir).map((f) => f.line), [3, 8]);

    writeFileSync(entry, empty + '<style>aside.side { min-height: 49px; }</style>', 'utf8');
    assert.deepEqual(compactNavigation.run(dir), []);

    writeFileSync(entry, empty.replace('id="side"', 'id="side" style="min-height:49px"'), 'utf8');
    assert.deepEqual(compactNavigation.run(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
