import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as dataPreferences from '../skills/autoskill/app/autoskill/data-preferences.mjs';
import * as jev from '../skills/autoskill/app/autoskill/jev.mjs';
import * as jevExplore from '../skills/autoskill/app/autoskill/jev-explore.mjs';

test('jev setting keeps the switch, a valid request URL and the plain-text key', () => {
  const blank = dataPreferences.jevSetting(undefined);
  assert.equal(blank.enabled, true);
  assert.equal(blank.url, dataPreferences.DEFAULT_JEV_URL);
  assert.equal(blank.api_key, '');
  const saved = dataPreferences.jevSetting({ enabled: false, url: 'http://127.0.0.1:9/v1', api_key: ' mock-jev-key ' });
  assert.deepEqual([saved.enabled, saved.url, saved.api_key], [false, 'http://127.0.0.1:9/v1', 'mock-jev-key']);
  assert.equal(dataPreferences.jevSetting({ url: 'ftp://mock.example.test' }).url, dataPreferences.DEFAULT_JEV_URL);
});

test('settings update validates the Jev URL and stores it', () => {
  const root = mkdtempSync(join(tmpdir(), 'jev-settings-'));
  try {
    assert.throws(() => dataPreferences.update({ jev: { url: 'not a url' } }, root), /jev\.url/);
    const saved = dataPreferences.update({ jev: { enabled: true, url: 'http://127.0.0.1:9/v1', api_key: 'mock-jev-key' } }, root);
    assert.equal(saved.jev.url, 'http://127.0.0.1:9/v1');
    assert.equal(saved.jev.api_key, 'mock-jev-key');
    assert.equal(dataPreferences.update({ jev: { enabled: false } }, root).jev.enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without Jev, fast exploration hands control back and decide refuses to call out', async () => {
  const auto = await jevExplore.explore({ goal: '进入列表', exec: () => assert.fail('must not touch the browser'), cfg: null });
  assert.equal(auto.status, 'disabled');
  assert.deepEqual(auto.steps, []);
  await assert.rejects(jev.decide({ goal: 'g', state: {}, criteria: { a: 'A' }, instructions: 'i', cfg: null }), { code: 'disabled' });
});

test('decide posts to the configured request URL with the key', async () => {
  let seen = null;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      seen = { url: request.url, auth: request.headers.authorization, body: JSON.parse(body) };
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ model: 'jev-mock', answers: { next: { type: 'choice', choice: 'a', confidence: 0.9, probabilities: { a: 0.9, b: 0.1 } } } }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${server.address().port}/custom/jev`;
    const cfg = { key: 'mock-jev-key', url, model: 'jev-latest', auto: true, heal: true };
    const result = await jev.decide({ goal: 'g', state: {}, criteria: { a: 'A', b: 'B' }, instructions: 'i', cfg });
    assert.equal(result.choice, 'a');
    assert.equal(seen.url, '/custom/jev');
    assert.equal(seen.auth, 'Bearer mock-jev-key');
    assert.equal(seen.body.model, 'jev-latest');
  } finally {
    server.close();
  }
});
