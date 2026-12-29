import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(new URL('..', import.meta.url).pathname);
const intervalSpec = JSON.parse(readFileSync(resolve(repoRoot, 'scripts/task-check/interval.json'), 'utf8'));
const bloodEngineSrc = readFileSync(resolve(repoRoot, 'cli/design_engine.blood'), 'utf8');
const bloodTestSrc = readFileSync(resolve(repoRoot, 'cli/verify_design_engine_tests.blood'), 'utf8');

function runDesignCasesCli(specPath) {
  const out = execFileSync(
    process.execPath,
    ['skills/autoskill/scripts/design-cases.mjs', specPath],
    { cwd: repoRoot, encoding: 'utf8' }
  );
  return JSON.parse(out);
}

function bloodIntBva(min, max) {
  const middle = min + Math.floor((max - min) / 2);
  const candidates = [min - 1, min, min + 1, max - 1, max, max + 1, middle];
  return [...new Set(candidates)];
}

function bloodOrthogonalRows(q, factors) {
  const names = Object.keys(factors);
  const rows = [];
  for (let x = 0; x < q; x++) {
    for (let y = 0; y < q; y++) {
      const cols = [x, y, (x + y) % q, (x + 2 * y) % q];
      const row = {};
      for (let i = 0; i < names.length; i++) {
        row[names[i]] = factors[names[i]][cols[i]];
      }
      rows.push(row);
    }
  }
  return rows;
}

function assertExactOncePairs(factors, rows) {
  const names = Object.keys(factors);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i];
      const b = names[j];
      for (const va of factors[a]) {
        for (const vb of factors[b]) {
          const hits = rows.filter(r => r[a] === va && r[b] === vb).length;
          assert.equal(hits, 1, `Expected (${a}=${va}, ${b}=${vb}) exactly once, got ${hits}`);
        }
      }
    }
  }
}

function constrainedPairwise(factors, constraints) {
  const n = factors.length;
  const pairForbidden = (i, vi, j, vj) => {
    const fa = factors[i].name;
    const va = factors[i].values[vi];
    const fb = factors[j].name;
    const vb = factors[j].values[vj];
    return constraints.some(c =>
      (c.factor_a === fa && c.value_a === va && c.factor_b === fb && c.value_b === vb) ||
      (c.factor_a === fb && c.value_a === vb && c.factor_b === fa && c.value_b === va)
    );
  };
  const isRowValid = row => {
    for (let i = 0; i < n; i++) {
      if (row[i] < 0) continue;
      for (let j = i + 1; j < n; j++) {
        if (row[j] < 0) continue;
        if (pairForbidden(i, row[i], j, row[j])) return false;
      }
    }
    return true;
  };
  const key = (i, vi, j, vj) => `${i}:${vi}|${j}:${vj}`;
  const covered = new Set();
  const skipped = new Set();
  const rows = [];

  const complete = (row, idx) => {
    if (idx >= n) return isRowValid(row);
    if (row[idx] >= 0) return complete(row, idx + 1);
    const vcount = factors[idx].values.length;
    const used = new Array(vcount).fill(false);
    for (let picked = 0; picked < vcount; picked++) {
      let bestV = -1;
      let bestScore = -1;
      for (let v = 0; v < vcount; v++) {
        if (used[v]) continue;
        row[idx] = v;
        if (!isRowValid(row)) continue;
        let score = 0;
        for (let p = 0; p < n; p++) {
          if (p === idx || row[p] < 0) continue;
          const pk = p < idx ? key(p, row[p], idx, v) : key(idx, v, p, row[p]);
          if (!covered.has(pk)) score++;
        }
        if (bestV < 0 || score > bestScore) {
          bestV = v;
          bestScore = score;
        }
      }
      if (bestV < 0) {
        row[idx] = -1;
        return false;
      }
      used[bestV] = true;
      row[idx] = bestV;
      if (complete(row, idx + 1)) return true;
    }
    row[idx] = -1;
    return false;
  };

  for (let guard = 0; guard < 1024; guard++) {
    let seed = null;
    for (let i = 0; i < n && !seed; i++) {
      for (let j = i + 1; j < n && !seed; j++) {
        for (let vi = 0; vi < factors[i].values.length && !seed; vi++) {
          for (let vj = 0; vj < factors[j].values.length && !seed; vj++) {
            const pk = key(i, vi, j, vj);
            if (!pairForbidden(i, vi, j, vj) && !covered.has(pk) && !skipped.has(pk)) {
              seed = { i, vi, j, vj, pk };
            }
          }
        }
      }
    }
    if (!seed) break;
    const row = new Array(n).fill(-1);
    row[seed.i] = seed.vi;
    row[seed.j] = seed.vj;
    if (!complete(row, 0)) {
      skipped.add(seed.pk);
      continue;
    }
    const obj = {};
    for (let fi = 0; fi < n; fi++) {
      obj[factors[fi].name] = factors[fi].values[row[fi]];
    }
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        covered.add(key(p, row[p], q, row[q]));
      }
    }
    rows.push(obj);
  }

  let totalValid = 0;
  let coveredValid = 0;
  let violations = 0;
  for (const r of rows) {
    for (const c of constraints) {
      if (r[c.factor_a] === c.value_a && r[c.factor_b] === c.value_b) violations++;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let vi = 0; vi < factors[i].values.length; vi++) {
        for (let vj = 0; vj < factors[j].values.length; vj++) {
          if (pairForbidden(i, vi, j, vj)) continue;
          totalValid++;
          const hit = rows.some(r => r[factors[i].name] === factors[i].values[vi] && r[factors[j].name] === factors[j].values[vj]);
          if (hit) coveredValid++;
        }
      }
    }
  }
  return { rows, stats: { totalValid, coveredValid, violations } };
}

test('design-diff: interval.json 7 BVA values and L4 orthogonal array match Blood design_engine', () => {
  const jsRows = runDesignCasesCli('scripts/task-check/interval.json');
  assert.equal(jsRows.length, 11);

  const jsBva = jsRows.slice(0, 7);
  const jsBvaValues = jsBva.map(r => r.data.minutes);
  const bloodBvaValues = bloodIntBva(intervalSpec.min, intervalSpec.max);
  assert.deepEqual(jsBvaValues, [0, 1, 2, 525599, 525600, 525601, 262800]);
  assert.deepEqual(jsBvaValues, bloodBvaValues);

  // Also verify Blood unit test's 5..1440 interval produces exact 7 values.
  assert.deepEqual(bloodIntBva(5, 1440), [4, 5, 6, 1439, 1440, 1441, 722]);
  assert.match(bloodTestSrc, /\["4", "5", "6", "1439", "1440", "1441", "722"\]/);

  // Diff L4 (4 rows) against JS design-cases.mjs output.
  const jsL4 = jsRows.filter(r => r.method === '正交 L4');
  assert.equal(jsL4.length, 4);
  const bloodL4 = bloodOrthogonalRows(2, intervalSpec.factors);
  assert.equal(bloodL4.length, 4);
  assert.deepEqual(
    jsL4.map(r => ({
      enabled: r.data.enabled,
      headed: r.data.headed,
      edit: r.data.edit
    })),
    bloodL4
  );
  assertExactOncePairs(intervalSpec.factors, jsL4.map(r => r.data));
  assertExactOncePairs(intervalSpec.factors, bloodL4);
});

test('design-diff: L9 (9 rows) and constrained mixed-level Pairwise cover 100% valid pairs with 0 violations', () => {
  const l9Factors = {
    env: ['dev', 'staging', 'prod'],
    channel: ['email', 'webhook', 'sms'],
    severity: ['low', 'medium', 'high'],
    format: ['json', 'html', 'text']
  };
  const l9Rows = bloodOrthogonalRows(3, l9Factors);
  assert.equal(l9Rows.length, 9);
  assertExactOncePairs(l9Factors, l9Rows);
  assert.match(bloodEngineSrc, /let cols: Vec<u64> = \[x, y, \(x \+ y\) % q, \(x \+ 2 \* y\) % q\]/);

  // Exact fixture from cli/verify_design_engine_tests.blood
  const pwFactors = [
    { name: 'os', values: ['linux', 'macos', 'windows'] },
    { name: 'browser', values: ['chromium', 'firefox', 'webkit'] },
    { name: 'auth', values: ['cookie', 'bearer'] },
    { name: 'locale', values: ['zh-CN', 'en-US'] }
  ];
  const pwConstraints = [
    { factor_a: 'os', value_a: 'linux', factor_b: 'browser', value_b: 'webkit' },
    { factor_a: 'os', value_a: 'windows', factor_b: 'browser', value_b: 'webkit' },
    { factor_a: 'browser', value_a: 'firefox', factor_b: 'auth', value_b: 'bearer' }
  ];
  const { rows, stats } = constrainedPairwise(pwFactors, pwConstraints);
  assert.ok(rows.length > 0);
  assert.equal(stats.violations, 0);
  assert.equal(stats.coveredValid, stats.totalValid);
  assert.ok(stats.totalValid > 0);
  assert.match(bloodTestSrc, /assert stats\.violations == 0/);
  assert.match(bloodTestSrc, /assert stats\.covered_valid_pairs == stats\.total_valid_pairs/);
});

test('design-diff: generated cases carry required metadata and leak zero plaintext credentials', () => {
  const jsRows = runDesignCasesCli('scripts/task-check/interval.json');
  const rawJs = JSON.stringify(jsRows);
  assert.doesNotMatch(rawJs, /hunter2-plain|sk-plaintext|sk-live|Bearer\s+[A-Za-z0-9._-]+/i);

  for (const row of jsRows) {
    assert.ok(typeof row.method === 'string' && row.method.trim().length > 0);
    assert.ok(typeof row.expected === 'string' && row.expected.trim().length > 0);
    assert.equal(row.status, 'draft');
  }

  // Verify Blood design_eng_Case contract carries all required fields.
  for (const field of [
    'rule_source: str',
    'method: str',
    'test_data: Vec<design_eng_Kv>',
    'steps: Vec<str>',
    'business_assertions: Vec<str>',
    'cleanup: Vec<str>',
    'status: str = "draft"'
  ]) {
    assert.ok(bloodEngineSrc.includes(field), `Missing field in design_eng_Case: ${field}`);
  }
  assert.ok(bloodEngineSrc.includes('rule_spec_is_env_placeholder'));
  assert.ok(bloodEngineSrc.includes('rule_spec_contains_plaintext_secret_literal'));

  // Run Blood unit tests when blood CLI is installed.
  const bloodOut = execFileSync(
    'blood',
    ['test', '-k', 'design_engine'],
    {
      cwd: resolve(repoRoot, 'cli'),
      encoding: 'utf8',
      env: {
        ...process.env,
        BLOOD_HOME: process.env.BLOOD_HOME || '/tmp/blood-home',
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || '/tmp/blood-cache',
        TMPDIR: process.env.TMPDIR || '/tmp'
      }
    }
  );
  assert.match(bloodOut, /passed=7\s+failed=0\s+skipped=0\s+refused=0/);
});
