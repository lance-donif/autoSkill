import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { design as jsDesign } from '../skills/autoskill/scripts/design-cases.mjs';

const repoRoot = resolve(new URL('..', import.meta.url).pathname);
const intervalSpec = JSON.parse(readFileSync(resolve(repoRoot, 'scripts/task-check/interval.json'), 'utf8'));
const BLOOD_BIN = process.env.AUTOSKILL_BLOOD_BIN || '';

function ensureBloodBinary(dir) {
  if (BLOOD_BIN) return resolve(BLOOD_BIN);
  const out = join(dir, 'autoskill-blood');
  execFileSync('blood', ['build', 'autoskill_bin.main', '--dev', '-o', out], {
    cwd: resolve(repoRoot, 'cli'),
    env: process.env,
    stdio: 'pipe',
  });
  return out;
}

function assertExactOncePairs(factors, rows) {
  const names = Object.keys(factors);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i];
      const b = names[j];
      for (const va of factors[a]) {
        for (const vb of factors[b]) {
          const hits = rows.filter(r => String(r[a]) === String(va) && String(r[b]) === String(vb)).length;
          assert.equal(hits, 1, `Expected (${a}=${va}, ${b}=${vb}) exactly once, got ${hits}`);
        }
      }
    }
  }
}

function rowToDataMap(c) {
  const out = {};
  for (const kv of c.test_data || []) out[kv.key] = kv.value;
  return out;
}

test('design-diff: compiled Blood CLI matches design-cases.mjs on interval.json BVA and L4', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-design-diff-'));
  try {
    const bin = ensureBloodBinary(tmp);
    const jsRows = jsDesign(intervalSpec);
    assert.equal(jsRows.length, 11);

    const bloodOut = execFileSync(bin, ['design', 'generate', resolve(repoRoot, 'scripts/task-check/interval.json')], {
      encoding: 'utf8',
      env: { ...process.env, AUTOSKILL_AI_MODE: 'off' },
    });
    const bloodResp = JSON.parse(bloodOut);
    assert.equal(bloodResp.ok, true);
    assert.equal(bloodResp.source, 'rules_only');
    assert.equal(bloodResp.fallback_reason, '');
    assert.equal(bloodResp.cases.length, 11);

    // Diff all 7 BVA values against JS reference.
    const jsBvaVals = jsRows.slice(0, 7).map(r => String(r.data.minutes));
    const bloodBvaVals = bloodResp.cases.slice(0, 7).map(c => rowToDataMap(c).minutes);
    assert.deepEqual(bloodBvaVals, [0, 1, 2, 525599, 525600, 525601, 262800].map(String));
    assert.deepEqual(bloodBvaVals, jsBvaVals);

    // Diff all 4 L4 orthogonal rows (exact level tuples + exact-once pair coverage).
    const jsL4 = jsRows.filter(r => r.method === '正交 L4').map(r => ({
      minutes: String(r.data.minutes),
      enabled: String(r.data.enabled),
      headed: String(r.data.headed),
      edit: String(r.data.edit),
    }));
    const bloodL4 = bloodResp.cases.filter(c => c.method === '正交 L4').map(rowToDataMap);
    assert.equal(bloodL4.length, 4);
    assert.deepEqual(bloodL4, jsL4);
    assertExactOncePairs(intervalSpec.factors, bloodL4);

    // CLI delegation through design-cases.mjs with AUTOSKILL_BLOOD_BIN emits parity metadata.
    const delegated = JSON.parse(execFileSync(
      process.execPath,
      ['skills/autoskill/scripts/design-cases.mjs', 'scripts/task-check/interval.json'],
      { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, AUTOSKILL_BLOOD_BIN: bin, AUTOSKILL_AI_MODE: 'off' } },
    ));
    assert.equal(delegated.length, 11);
    assert.deepEqual(delegated.map(r => r.data), jsRows.map(r => r.data));
    for (const row of delegated) {
      assert.equal(row.source, 'rules_only');
      assert.equal(row.status, 'draft');
      assert.ok(Array.isArray(row.steps) && row.steps.length > 0);
      assert.ok(Array.isArray(row.business_assertions) && row.business_assertions.length > 0);
      assert.ok(Array.isArray(row.cleanup) && row.cleanup.length > 0);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('design-diff: compiled Blood CLI covers L9 and constrained mixed-level Pairwise with 0 violations', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-design-diff-pw-'));
  try {
    const bin = ensureBloodBinary(tmp);
    const l9SpecPath = join(tmp, 'l9.json');
    const l9Factors = {
      env: ['dev', 'staging', 'prod'],
      channel: ['email', 'webhook', 'sms'],
      severity: ['low', 'medium', 'high'],
      format: ['json', 'html', 'text'],
    };
    writeFileSync(l9SpecPath, JSON.stringify({
      factors: Object.entries(l9Factors).map(([name, values]) => ({ name, values })),
      default_rule_source: 'REQ-OA-L9',
      default_accept: '组合通知内容完整',
    }));
    const l9Resp = JSON.parse(execFileSync(bin, ['design', 'generate', l9SpecPath], {
      encoding: 'utf8',
      env: { ...process.env, AUTOSKILL_AI_MODE: 'off' },
    }));
    assert.equal(l9Resp.ok, true);
    assert.equal(l9Resp.cases.length, 9);
    assertExactOncePairs(l9Factors, l9Resp.cases.map(rowToDataMap));

    const pwSpecPath = join(tmp, 'pw.json');
    writeFileSync(pwSpecPath, JSON.stringify({
      factors: [
        { name: 'os', values: ['linux', 'macos', 'windows'] },
        { name: 'browser', values: ['chromium', 'firefox', 'webkit'] },
        { name: 'auth', values: ['cookie', 'bearer'] },
        { name: 'locale', values: ['zh-CN', 'en-US'] },
      ],
      constraints: [
        { factor_a: 'OS', value_a: 'linux', factor_b: 'browser', value_b: 'webkit' },
        { factor_a: 'os', value_a: 'windows', factor_b: 'BROWSER', value_b: 'webkit' },
        { factor_a: 'browser', value_a: 'firefox', factor_b: 'auth', value_b: 'bearer' },
      ],
      default_rule_source: 'REQ-PW-DIFF',
      default_accept: '合法组合执行通过',
    }));
    const pwResp = JSON.parse(execFileSync(bin, ['design', 'generate', pwSpecPath], {
      encoding: 'utf8',
      env: { ...process.env, AUTOSKILL_AI_MODE: 'off' },
    }));
    assert.equal(pwResp.ok, true);
    assert.ok(pwResp.cases.length > 0);
    assert.equal(pwResp.pairwise_stats.violations, 0);
    assert.equal(pwResp.pairwise_stats.covered_valid_pairs, pwResp.pairwise_stats.total_valid_pairs);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('design-diff: generated cases leak zero plaintext credentials and reject forbidden sources', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'autoskill-design-diff-sec-'));
  try {
    const bin = ensureBloodBinary(tmp);
    const badPath = join(tmp, 'bad.json');
    writeFileSync(badPath, JSON.stringify({
      requirement_id: 'REQ-BAD',
      title: 'bad',
      expected_outcomes: [{ description: 'ok', expected_source: 'observed_response' }],
    }));
    assert.throws(() => execFileSync(bin, ['design', 'validate', badPath], { encoding: 'utf8', stdio: 'pipe' }));

    const secretPath = join(tmp, 'secret.json');
    writeFileSync(secretPath, JSON.stringify({
      requirement_id: 'REQ-SEC',
      title: 'password=${ENV:SAFE} api_key=sk-live-secret12345',
      expected_outcomes: [{ description: 'ok', expected_source: 'requirement' }],
    }));
    assert.throws(() => execFileSync(bin, ['design', 'validate', secretPath], { encoding: 'utf8', stdio: 'pipe' }));

    const bloodOut = execFileSync('blood', ['test', '-k', 'design_engine'], {
      cwd: resolve(repoRoot, 'cli'),
      encoding: 'utf8',
      env: process.env,
    });
    assert.match(bloodOut, /failed=0\s+skipped=0\s+refused=0/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
