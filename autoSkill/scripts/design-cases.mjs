// 角色说明：独立差分基准 + 离线规则回退（严禁改为纯薄委托）。
// Draft test data for an integer field and independent categorical factors.
// The caller supplies the business oracles. This script never marks a case passed.
// Exports `design()` and `withKnowledge()` for JS callers; CLI delegates to
// `autoskill-blood design` when AUTOSKILL_BLOOD_BIN is available.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function design(spec) {
  const { field, min, max, accept, reject, factors } = spec;
  if (![field, accept, reject].every(x => typeof x === 'string' && x.trim()) || accept === reject ||
      ![min, max, min - 1, max + 1, max - min].every(Number.isSafeInteger) || min > max) {
    throw Error('Supply an integer interval and distinct accept/reject expectations');
  }
  const rows = [];
  function add(method, data, expected) {
    rows.push({ id: 'D' + (rows.length + 1), method, data, expected, status: 'draft' });
  }
  const middle = min + Math.floor((max - min) / 2);
  const values = new Set([min - 1, min, min + 1, max - 1, max, max + 1, middle]);
  for (const value of values) {
    const group = value < min ? '低于下限' : value > max ? '高于上限' : '有效';
    const boundary = Math.min(Math.abs(value - min), Math.abs(value - max)) <= 1;
    add('等价类/' + group + (boundary ? ' + 边界值' : ''), { [field]: value },
      value < min || value > max ? reject : accept);
  }
  if (factors === undefined) return rows;
  const names = Object.keys(factors);
  const q = factors[names[0]]?.length;
  if (![2, 3].includes(q) || names.length < 2 || names.length > q + 1 || names.includes(field) ||
      names.some(name => !name.trim() || !Array.isArray(factors[name]) || factors[name].length !== q ||
        new Set(factors[name]).size !== q || factors[name].some(x =>
          !['boolean','string','number'].includes(typeof x) || typeof x === 'number' && !Number.isFinite(x)))) {
    throw Error('Expected 2–3 binary or 2–4 ternary factors with distinct scalar levels');
  }
  // OA(q², q+1, q, 2): x, y, x+y, x+2y over the prime field of order q.
  for (let x = 0; x < q; x++) for (let y = 0; y < q; y++) {
    const indices = [x, y, (x + y) % q, (x + 2*y) % q];
    const combination = Object.fromEntries(names.map((name, i) => [name, factors[name][indices[i]]]));
    add('正交 L' + q*q, { [field]: middle, ...combination }, accept);
  }
  return rows;
}

// Consume project-scoped context as data only. The verified spec remains the oracle.
export function withKnowledge(spec, context) {
  if (!spec.project_id || context.project_id !== spec.project_id || !Array.isArray(context.kb)) {
    throw Error('A matching project context is required');
  }
  const rows = design(spec);
  const seen = new Set(rows.map(row => row.data[spec.field]));
  const entries = context.kb.filter(k => k.project_id === spec.project_id);
  let eligible = 0;
  const used = [];
  for (const k of entries) {
    if (k.category !== 'design-example' || !k.id) continue;
    let example;
    try { example = JSON.parse(k.content); } catch { continue; }
    if (example?.field !== spec.field || !Number.isSafeInteger(example.value)) continue;
    eligible++;
    const n = example.value;
    if (seen.has(n)) continue;
    seen.add(n);
    used.push(k.id);
    rows.push({ id: 'D' + (rows.length + 1), method: '知识库回归', data: { [spec.field]: n },
      expected: n < spec.min || n > spec.max ? spec.reject : spec.accept,
      knowledge_id: k.id, status: 'draft' });
  }
  return { rows, knowledge: { read: entries.length, eligible, used,
    adoption: entries.length ? used.length / entries.length : null } };
}

function coerceScalar(raw, refTypes) {
  if (refTypes.has('boolean') && (raw === 'true' || raw === 'false')) return raw === 'true';
  if (refTypes.has('number') && /^-?\d+$/.test(raw)) return Number(raw);
  return raw;
}

function adaptBloodCasesToRows(bloodResp, spec) {
  const refTypes = new Map();
  refTypes.set(spec.field, new Set(['number']));
  if (spec.factors && typeof spec.factors === 'object') {
    for (const [k, vals] of Object.entries(spec.factors)) {
      refTypes.set(k, new Set((vals || []).map(v => typeof v)));
    }
  }
  return (bloodResp.cases || []).map((c, idx) => {
    const data = {};
    for (const kv of c.test_data || []) {
      const types = refTypes.get(kv.key) || new Set();
      data[kv.key] = coerceScalar(kv.value, types);
    }
    const row = {
      id: 'D' + (idx + 1),
      method: c.method,
      data,
      expected: (c.business_assertions || [])[0] ?? '',
      source: c.source || bloodResp.source || 'rules_only',
      rule_source: c.rule_source || '',
      steps: c.steps || [],
      business_assertions: c.business_assertions || [],
      cleanup: c.cleanup || [],
      status: c.status || 'draft',
    };
    if (c.knowledge_id) row.knowledge_id = c.knowledge_id;
    return row;
  });
}

const DELEGATE_ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT',
  'HOME', 'USER', 'USERPROFILE', 'HOMEPATH', 'HOMEDRIVE',
  'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'ComSpec',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'AUTOSKILL_DATA_DIR', 'AUTOSKILL_ROOT', 'AUTOSKILL_BLOOD_BIN',
  'AUTOSKILL_STORE_MODE', 'AUTOSKILL_VERSION_READ_MODE', 'AUTOSKILL_EVIDENCE_VIEW_MODE',
  'AUTOSKILL_AI_MODE', 'AUTOSKILL_AI_BASE_URL', 'AUTOSKILL_AI_MODEL',
  'AUTOSKILL_AI_TIMEOUT_MS', 'AUTOSKILL_AI_ALLOWED_HOSTS',
  'AUTOSKILL_RG_BIN',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'NO_PROXY', 'no_proxy',
];

function buildDelegateEnv() {
  const env = {};
  for (const key of DELEGATE_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function delegateToBlood(specPath, spec, context) {
  const bin = process.env.AUTOSKILL_BLOOD_BIN;
  if (!bin || !existsSync(bin)) return null;
  // When --context is piped directly without AUTOSKILL_DATA_DIR, keep JS withKnowledge()
  // exact so piped synthetic contexts remain supported.
  if (context && !process.env.AUTOSKILL_DATA_DIR) return null;
  try {
    const args = ['design', 'generate', specPath];
    if (context && spec.project_id) {
      args.push('--project', spec.project_id);
    }
    const out = execFileSync(bin, args, { encoding: 'utf8', env: buildDelegateEnv() });
    const parsed = JSON.parse(out);
    if (!parsed || parsed.ok !== true) return null;
    const rows = adaptBloodCasesToRows(parsed, spec);
    if (context) {
      const ks = parsed.knowledge_summary || { read: 0, eligible: 0, used: [], adoption: null };
      return {
        rows,
        knowledge: {
          read: ks.read ?? 0,
          eligible: ks.eligible ?? 0,
          used: ks.used ?? [],
          adoption: ks.adoption ?? null,
        },
      };
    }
    return rows;
  } catch {
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const specPath = process.argv[2];
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  const hasCtx = process.argv[3] === '--context';
  const context = hasCtx ? JSON.parse(readFileSync(0, 'utf8')) : null;
  const delegated = delegateToBlood(specPath, spec, context);
  const result = delegated !== null
    ? delegated
    : (hasCtx ? withKnowledge(spec, context) : design(spec));
  console.log(JSON.stringify(result, null, 2));
}
