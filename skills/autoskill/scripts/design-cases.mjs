// Draft test data for an integer field and independent categorical factors.
// The caller supplies the business oracles. This script never marks a case passed.
import { readFileSync } from 'node:fs';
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const result = process.argv[3] === '--context'
    ? withKnowledge(spec, JSON.parse(readFileSync(0, 'utf8'))) : design(spec);
  console.log(JSON.stringify(result, null, 2));
}
