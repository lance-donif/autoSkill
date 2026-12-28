import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = path => readFileSync(new URL('../skills/autoskill/' + path, import.meta.url), 'utf8');
const examples = file => [...read('references/' + file).matchAll(/```sh\n([\s\S]*?)```/g)]
  .flatMap(match => match[1].trim().split(/\r?\n/));

test('skill references resolve and executable examples use the Blood entry point', () => {
  const main = read('SKILL.md');
  const refs = [...main.matchAll(/\]\((references\/[^)]+\.md)\)/g)].map(match => match[1]);
  assert.ok(refs.length);
  for (const path of refs) {
    assert.ok(read(path).trim(), path);
    for (const line of examples(path.slice('references/'.length))) assert.match(line, /^autoskill /);
  }
});

test('screenshot example records a verifiable path before replay and reporting', () => {
  const lines = examples('flow.md');
  const steps = lines.filter(line => line.startsWith('autoskill record step '));
  assert.match(steps[0], / goto https?:\/\//);
  assert.match(steps.at(-1), / assert_(visible|text) /);
  const shot = steps.findIndex(line => line.includes(' screenshot css '));
  assert.ok(shot > 0 && steps.slice(0,shot).some(line => line.includes(' assert_text ')));
  assert.equal(lines.filter(line => line.includes(' screenshot ')).length, 1);
  let i = -1;
  for (const command of ['project list','project add','record start','record step','pw open','pw snapshot',
    'pw click','record step','record stop','pw close','replay','report']) {
    i = lines.findIndex((line, j) => j > i && line.startsWith('autoskill ' + command));
    assert.ok(i >= 0, command);
  }
});

test('API example stands alone and asserts response content before reporting', () => {
  const lines = examples('replay-and-assets.md');
  assert.match(lines[0], /^autoskill project list$/);
  assert.match(lines.find(line => line.startsWith('autoskill case add-api ')), / GET https?:\/\/\S+ 200 .+state.+ready/);
  assert.match(lines.at(-2), /^autoskill replay /);
  assert.match(lines.at(-1), /^autoskill report /);
});
