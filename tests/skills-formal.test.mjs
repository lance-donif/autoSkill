import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AUTOSKILL_DIR = join(ROOT, 'autoSkill');
const SKILL_SPECS = [
  { name: 'autoskill', dir: AUTOSKILL_DIR },
  { name: 'blood', dir: join(ROOT, 'skills', 'blood') },
  { name: 'asi-climb', dir: join(ROOT, 'skills', 'asi-climb') },
];

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  assert.ok(match, 'SKILL.md must start with YAML frontmatter block');
  const fields = new Map();
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const colon = line.indexOf(':');
    assert.ok(colon > 0, `Invalid frontmatter line: ${line}`);
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    assert.ok(!fields.has(key), `Duplicate frontmatter key: ${key}`);
    fields.set(key, val);
  }
  return fields;
}

function stripFencedCodeBlocks(md) {
  const out = [];
  let inFence = false;
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function collectMarkdownLinks(md) {
  const clean = stripFencedCodeBlocks(md);
  const links = [];
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    links.push(m[1]);
  }
  return links;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('skills formal: frontmatter name, single-line JSON description, and negative boundary', () => {
  for (const { name: skill, dir } of SKILL_SPECS) {
    const skillMd = join(dir, 'SKILL.md');
    assert.ok(existsSync(skillMd), `Missing ${skillMd}`);
    const content = readFileSync(skillMd, 'utf8');
    const fm = parseFrontmatter(content);

    const name = fm.get('name');
    assert.equal(name, skill, `Frontmatter name must match skill id ${skill}`);
    assert.match(name, /^[a-z][a-z0-9-]*$/);

    const rawDesc = fm.get('description');
    assert.ok(rawDesc, `${skill}: missing description`);
    assert.ok(!rawDesc.includes('\n') && !rawDesc.includes('\r'), `${skill}: description must be single-line`);
    assert.ok(rawDesc.startsWith('"') && rawDesc.endsWith('"'), `${skill}: description must be double-quoted`);

    const parsedDesc = JSON.parse(rawDesc);
    assert.equal(typeof parsedDesc, 'string');
    assert.ok(parsedDesc.length >= 20, `${skill}: description too short`);
    assert.match(parsedDesc, /Do NOT use for\b/i, `${skill}: description must include negative boundary`);
    assert.notEqual(fm.get('hidden'), 'true', `${skill}: must not set hidden: true in frontmatter`);
  }
});

test('skills formal: all relative markdown links resolve on disk without out-of-bounds traversal', () => {
  let totalChecked = 0;
  for (const { name: skill, dir: skillRoot } of SKILL_SPECS) {
    const mdFiles = [join(skillRoot, 'SKILL.md')];
    const refsDir = join(skillRoot, 'references');
    if (existsSync(refsDir)) {
      for (const f of readdirSync(refsDir)) {
        if (f.endsWith('.md')) mdFiles.push(join(refsDir, f));
      }
    }

    for (const mdFile of mdFiles) {
      const content = readFileSync(mdFile, 'utf8');
      for (const rawTarget of collectMarkdownLinks(content)) {
        if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
        const targetPath = rawTarget.split('#')[0];
        if (!targetPath) continue;

        const upMatches = targetPath.match(/\.\.\//g) || [];
        assert.ok(
          upMatches.length <= 1,
          `Relative link exceeds max upward depth (1): ${rawTarget} in ${relative(ROOT, mdFile)}`,
        );

        const resolved = resolve(dirname(mdFile), targetPath);
        const relToSkill = relative(skillRoot, resolved);
        assert.ok(
          !relToSkill.startsWith('..'),
          `Relative link escapes skill root ${skill}: ${rawTarget} in ${relative(ROOT, mdFile)}`,
        );
        assert.ok(
          existsSync(resolved),
          `Dead relative link: ${rawTarget} in ${relative(ROOT, mdFile)}`,
        );
        totalChecked += 1;
      }
    }
  }
  assert.ok(totalChecked > 0, 'Expected at least one relative markdown link checked across skills');
});

test('skills formal: every documented autoskill CLI subcommand in SKILL.md and skills_doc.blood is dispatched in cli/main.blood', () => {
  const skillMd = readFileSync(join(AUTOSKILL_DIR, 'SKILL.md'), 'utf8');
  const skillsDocBlood = readFileSync(join(ROOT, 'cli', 'skills_doc.blood'), 'utf8');
  const mainBlood = readFileSync(join(ROOT, 'cli', 'main.blood'), 'utf8');

  const docLines = [];
  for (const m of skillsDocBlood.matchAll(/buf\.push_str\("((?:[^"\\]|\\.)*)"\)/g)) {
    docLines.push(JSON.parse(`"${m[1]}"`));
  }
  const combined = `${skillMd}\n${docLines.join('')}`;

  const verbs = new Set();
  for (const m of combined.matchAll(/^autoskill\s+([a-z][a-z0-9-]*)\b/gm)) {
    verbs.add(m[1]);
  }
  assert.ok(verbs.size >= 16, `Expected >=16 documented CLI verbs across SKILL.md + skills_doc.blood, got ${verbs.size}`);
  assert.ok(verbs.has('skills'), 'Expected documented "skills" verb');

  for (const verb of verbs) {
    const dispatched = new RegExp(`verb\\s*==\\s*"${verb}"`).test(mainBlood);
    assert.ok(dispatched, `Documented autoskill verb "${verb}" missing dispatch in cli/main.blood`);
  }
  const skillMdDoc = readFileSync(join(AUTOSKILL_DIR, 'SKILL.md'), 'utf8');
  const skillsDocSrc = readFileSync(join(ROOT, 'cli', 'skills_doc.blood'), 'utf8');
  for (const [label, text] of [['SKILL.md', skillMdDoc], ['cli/skills_doc.blood', skillsDocSrc]]) {
    assert.ok(!/\bautoskill\s+kb\s+add\b/.test(text), `${label} must use 'kb upsert', not invalid 'kb add'`);
    assert.ok(!/\bautoskill\s+report\b[^\n`]*--out\b/.test(text), `${label} must use positional 'report <ID> <dir>', not invalid '--out'`);
  }
});

test('skills formal: validate_pw_command blacklist matches built-in troubleshoot skill documentation', () => {
  const secBlood = readFileSync(join(ROOT, 'cli', 'security.blood'), 'utf8');
  const skillsDocBlood = readFileSync(join(ROOT, 'cli', 'skills_doc.blood'), 'utf8');

  const fnMatch = secBlood.match(/if\s+base\s*==\s*"install"[\s\S]*?return false\s*\}/);
  assert.ok(fnMatch, 'Expected validate_pw_command blacklist block in cli/security.blood');

  const denied = [...fnMatch[0].matchAll(/base\s*==\s*"([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.ok(denied.length >= 20, `Expected >=20 blacklisted pw commands, got ${denied.length}`);

  const lineMatch = skillsDocBlood.match(/validate_pw_command`[^\n]+/);
  assert.ok(lineMatch, 'Expected validate_pw_command description line in cli/skills_doc.blood');

  for (const cmd of denied) {
    assert.ok(
      lineMatch[0].includes(`\`${cmd}\``),
      `Blacklisted pw command "${cmd}" in cli/security.blood is missing from cli/skills_doc.blood`,
    );
  }
});

test('skills formal: zero .cmd/.ps1 wrappers in autoSkill/, dev launcher & runtime scripts pass syntax checks', () => {
  const autoskillRoot = AUTOSKILL_DIR;
  for (const forbidden of ['autoskill.cmd', 'autoskill.ps1']) {
    assert.ok(
      !existsSync(join(autoskillRoot, forbidden)),
      `Forbidden wrapper script must not exist in autoSkill/: ${forbidden}`,
    );
  }
  assert.ok(existsSync(join(ROOT, 'scripts', 'autoskill-dev.sh')), 'Missing dev launcher scripts/autoskill-dev.sh');
  execFileSync('sh', ['-n', join(ROOT, 'scripts', 'autoskill-dev.sh')], { stdio: 'pipe' });

  const requiredFiles = [
    'SKILL.md',
    'scripts/export-report.mjs',
    'scripts/captcha-marrow.mjs',
    'scripts/design-cases.mjs',
  ];
  for (const rel of requiredFiles) {
    const full = join(autoskillRoot, rel);
    assert.ok(existsSync(full), `Missing required skill asset: ${rel}`);
    assert.ok(statSync(full).size > 0, `Empty required skill asset: ${rel}`);
  }

  for (const scriptRel of ['scripts/export-report.mjs', 'scripts/captcha-marrow.mjs', 'scripts/design-cases.mjs']) {
    const full = join(autoskillRoot, scriptRel);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  }

  const exportSrc = readFileSync(join(autoskillRoot, 'scripts/export-report.mjs'), 'utf8');
  for (const artifact of ['测试用例.xlsx', '测试简报.md', 'Bug清单.md']) {
    assert.ok(exportSrc.includes(artifact), `export-report.mjs missing deliverable name ${artifact}`);
  }
});

test('skills formal: zero plaintext secrets or hardcoded personal home paths', () => {
  const textExts = new Set(['.md', '.mjs', '.js', '.ps1', '.cmd', '.blood', '.py', '.json', '.css', '.html']);
  const secretPatterns = [
    { name: 'OpenAI-style key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
    { name: 'GitHub PAT', re: /\bghp_[A-Za-z0-9]{20,}\b/ },
    { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'Slack bot token', re: /\bxoxb-[A-Za-z0-9-]{20,}\b/ },
    { name: 'Hardcoded macOS user path', re: /\/Users\/(?!<|\$)[A-Za-z0-9._-]+\// },
    { name: 'Hardcoded Linux home path', re: /\/home\/(?!<|\$)[A-Za-z0-9._-]+\// },
    { name: 'Hardcoded Windows user path', re: /C:\\Users\\(?!<|\$|%)[A-Za-z0-9._-]+\\/ },
  ];

  const files = [];
  for (const { dir } of SKILL_SPECS) {
    files.push(...walkFiles(dir));
  }

  let scanned = 0;
  for (const file of files) {
    const name = file.slice(file.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot) : '';
    if (name !== 'autoskill' && !textExts.has(ext)) continue;

    const content = readFileSync(file, 'utf8');
    scanned += 1;
    for (const { name: patName, re } of secretPatterns) {
      assert.ok(
        !re.test(content),
        `Found ${patName} in ${relative(ROOT, file)}`,
      );
    }
  }
  assert.ok(scanned >= 15, `Expected >=15 skill files scanned, got ${scanned}`);
});

test('skills formal: asi-climb chart script enforces Gate 0, plateau pivot detection, stability, and SVG/HTML rendering', (t) => {
  const chartScript = join(ROOT, 'skills', 'asi-climb', 'scripts', 'climb-chart.mjs');
  assert.ok(existsSync(chartScript), 'Missing skills/asi-climb/scripts/climb-chart.mjs');
  execFileSync(process.execPath, ['--check', chartScript], { stdio: 'pipe' });

  // Verify workspace discovery manifest registers skills/
  const manifestPath = join(ROOT, '.agents', 'skills.json');
  assert.ok(existsSync(manifestPath), 'Missing .agents/skills.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.entries) && manifest.entries.some((e) => e.path === 'skills'));

  const dir = mkdtempSync(join(tmpdir(), 'autoskill-asi-climb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const run = (args) => JSON.parse(execFileSync(process.execPath, [chartScript, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  run(['init', dir, '--title', 'Parser Climb', '--metric', 'Throughput', '--unit', 'ops/s']);
  run(['log', dir, '--run', 'r0', '--label', 'Base', '--score', '100', '--status', 'baseline', '--correctness', 'pass', '--wall-s', '12']);

  // Gate 0 fail-closed: failed correctness forces score=0 and status=discard even with high raw score
  const bad = run(['log', dir, '--run', 'r1', '--label', 'BadCache', '--score', '999', '--status', 'keep', '--correctness', 'fail']);
  assert.equal(bad.entry.score, 0);
  assert.equal(bad.entry.status, 'discard');
  assert.equal(bad.summary.best_score, 100);
  assert.equal(bad.summary.plateau_streak, 1);

  // Second non-improving run triggers recommend_pivot
  const flat = run(['log', dir, '--run', 'r2', '--label', 'Tweak', '--score', '98', '--status', 'discard', '--correctness', 'pass']);
  assert.equal(flat.summary.plateau_streak, 2);
  assert.equal(flat.summary.recommend_pivot, true);

  // Duplicate run_id must be rejected
  assert.throws(() => execFileSync(process.execPath, [chartScript, 'log', dir, '--run', 'r2', '--score', '120', '--status', 'keep', '--correctness', 'pass'], { stdio: 'pipe' }));

  // Bold pivot beats frontier & resets plateau; 3 consistent runs reach stability
  const piv = run(['log', dir, '--run', 'r3', '--label', 'Rewrite', '--score', '180', '--status', 'pivot', '--correctness', 'pass']);
  assert.equal(piv.summary.best_score, 180);
  assert.equal(piv.summary.plateau_streak, 0);
  assert.equal(piv.summary.recommend_pivot, false);

  const verify = (id, score) => run(['log', dir, '--run', id, '--score', score, '--status', 'verify',
    '--candidate', 'build-3', '--protocol', 'parser-fixed', '--correctness', 'pass']);
  verify('r4', '180');
  assert.equal(verify('r5', '182').summary.stability.ready, false);
  const s3 = verify('r6', '179');
  assert.equal(s3.summary.best_score, 180);
  assert.equal(s3.summary.plateau_streak, 0);
  assert.equal(s3.summary.stability.ready, true);
  assert.equal(s3.summary.stability.stable, true);

  const svg = readFileSync(join(dir, 'curve.svg'), 'utf8');
  const html = readFileSync(join(dir, 'dashboard.html'), 'utf8');
  assert.ok(svg.startsWith('<?xml') && svg.includes('<svg') && svg.includes('Parser Climb') && svg.includes('3-Run Stable'));
  assert.ok(html.includes('<!doctype html>') && html.includes('BadCache') && html.includes('Rewrite'));
});
