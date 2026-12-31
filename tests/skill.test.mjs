import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = path => readFileSync(new URL('../autoSkill/' + path, import.meta.url), 'utf8');
const shLines = text => [...text.matchAll(/```sh\n([\s\S]*?)```/g)]
  .flatMap(match => match[1].trim().split(/\r?\n/));

function loadCoreSkillMarkdown() {
  const bin = process.env.AUTOSKILL_BLOOD_BIN || process.env.AUTOSKILL_BIN || '';
  if (bin && existsSync(bin)) {
    const listed = execFileSync(bin, ['skills', 'list'], { encoding: 'utf8' });
    for (const topic of ['core', 'trie', 'api', 'design', 'troubleshoot']) {
      assert.match(listed, new RegExp(`\\b${topic}\\b`), `live skills list missing topic ${topic}`);
    }
    return execFileSync(bin, ['skills', 'get', 'core', '--full'], { encoding: 'utf8' });
  }
  // Source fallback when running pure-JS tests without compiled binary: reconstruct from cli/skills_doc.blood
  const src = readFileSync(new URL('../cli/skills_doc.blood', import.meta.url), 'utf8');
  const fnBody = src.match(/priv fn skills_doc_core[\s\S]*?^}/m)?.[0] ?? '';
  assert.ok(fnBody, 'cli/skills_doc.blood must define skills_doc_core');
  const parts = [];
  for (const m of fnBody.matchAll(/buf\.push_str\("((?:[^"\\]|\\.)*)"\)/g)) {
    parts.push(JSON.parse(`"${m[1]}"`).replaceAll('$$', '$'));
  }
  return parts.join('');
}

test('SKILL.md is a concise discovery stub and all sh examples use the autoskill entry point', () => {
  const main = read('SKILL.md');
  assert.ok(main.trim());
  assert.ok(main.includes('autoskill skills get core'), 'SKILL.md must point agents to autoskill skills get core');
  assert.ok(main.includes('autoskill skills list'), 'SKILL.md must document autoskill skills list');
  assert.ok(!main.includes('autoskill.cmd') && !main.includes('autoskill.ps1'), 'SKILL.md must not instruct .cmd/.ps1 wrappers');
  const lines = shLines(main);
  assert.ok(lines.length > 0);
  for (const line of lines) assert.match(line, /^autoskill /);
  for (const match of main.matchAll(/\]\((references\/[^)]+\.md)\)/g)) {
    assert.ok(read(match[1]).trim(), match[1]);
  }
});

test('core skill workflow records a verifiable path before replay and reporting', () => {
  const core = loadCoreSkillMarkdown();
  const section = core.match(/## 3\. 完整示例流程[\s\S]*?(?=\n## )/)?.[0] ?? '';
  assert.ok(section, 'Expected section 3 workflow in core skill doc');
  const lines = shLines(section);
  const steps = lines.filter(line => line.startsWith('autoskill record step '));
  assert.match(steps[0], / goto https?:\/\//);
  assert.match(steps.at(-1), / assert_(visible|text) /);
  const shot = steps.findIndex(line => line.includes(' screenshot css '));
  assert.ok(shot > 0 && steps.slice(0, shot).some(line => line.includes(' assert_text ')));
  assert.equal(lines.filter(line => line.includes(' screenshot ')).length, 1);
  let i = -1;
  for (const command of ['project list','project add','record start','record step','pw open','pw snapshot',
    'pw click','record step','record stop','pw close','replay','report']) {
    i = lines.findIndex((line, j) => j > i && line.startsWith('autoskill ' + command));
    assert.ok(i >= 0, command);
  }
});

test('API example stands alone and asserts response content before reporting', () => {
  const lines = shLines(read('references/replay-and-assets.md'));
  assert.match(lines[0], /^autoskill project list$/);
  assert.match(lines.find(line => line.startsWith('autoskill case add-api ')), / GET https?:\/\/\S+ 200 .+state.+ready/);
  assert.match(lines.at(-2), /^autoskill replay /);
  assert.match(lines.at(-1), /^autoskill report /);
});
