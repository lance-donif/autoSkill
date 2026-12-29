import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { design, withKnowledge } from '../skills/autoskill/scripts/design-cases.mjs';
import { start } from './support/server.mjs';

const spec = JSON.parse(readFileSync(new URL('../scripts/task-check/interval.json', import.meta.url)));
test('L4 and L9 contain every pair of levels exactly once', () => {
  for (const factors of [spec.factors, { a:[1,2,3], b:[1,2,3], c:[1,2,3], d:[1,2,3] }]) {
    const rows = design({ ...spec, factors }).filter(r => r.method.startsWith('正交'));
    const names = Object.keys(factors);
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) {
      for (const x of factors[a]) for (const y of factors[b]) {
        assert.equal(rows.filter(r => r.data[a] === x && r.data[b] === y).length, 1);
      }
    }
  }
  assert.throws(() => design({ ...spec, factors: { a:[1,2], b:[1,2,3] } }));
  assert.equal(design({ ...spec, min: 1, max: 1, factors: undefined }).length, 3);
});

test('generated partitions, boundary points and orthogonal rows exercise real task writes', async t => {
  const { api } = await start(t);
  await api('projects', { id: 'p', name: '演示', base_url: '' });
  const rows = design(spec);
  assert.deepEqual(rows.slice(0,7).map(r => r.data.minutes), [0,1,2,525599,525600,525601,262800]);
  assert.equal(rows.length, 11);
  for (const { id, data, expected } of rows) {
    const { minutes, enabled = false, headed = false, edit } = data;
    for (const update of edit === undefined ? [false, true] : [edit]) {
      const task = { id: id + Number(update), project_id: 'p', title: '巡检' };
      if (update) await api('tasks', task);
      const before = await api('data/export');
      const valid = minutes >= 1 && minutes <= 525600;
      assert.equal(expected, valid ? spec.accept : spec.reject);
      const body = { enabled, headed, rule: { kind: 'interval', minutes } };
      const code = valid ? 200 : 400;
      const result = update ? await api('tasks/' + task.id, { ...body, expected_revision: 1 }, code, 'PATCH')
        : await api('tasks', { ...task, ...body }, code);
      const after = await api('data/export');
      if (!valid) {
        assert.equal(result.error, 'invalid_task_rule');
        assert.deepEqual(after, before);
        continue;
      }
      assert.equal(after.revision, before.revision + 1);
      assert.deepEqual(after.tasks.find(r => r.id === task.id), result);
      assert.equal(result.rule.minutes, minutes);
      assert.equal(result.rule_text, '每 ' + minutes + ' 分钟');
      assert.equal(result.enabled, enabled);
      assert.equal(result.headed, headed);
      assert.equal(Boolean(result.next_due), enabled);
    }
  }
});

test('project context adds distinct KB regression inputs, with auditable sources', async t => {
  const { api, dir } = await start(t);
  await api('projects', { id: 'p', name: '演示', base_url: '' });
  const binary = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');
  const context = () => JSON.parse(execFileSync(binary, ['context', 'p', dir], { encoding: 'utf8' }));
  assert.equal(withKnowledge(spec, context()).knowledge.adoption, null);
  assert.throws(() => withKnowledge(spec, { project_id: 'q', kb: [] }));
  const baseline = await api('projects/p/design/generate', {});
  for (const [id, field, value] of [['a','minutes',15], ['b','minutes',525602],
    ['duplicate','minutes',1], ['other','days',4]]) {
    await api('knowledge/upsert', { id, project_id: 'p', category: 'design-example',
      title: id, content: JSON.stringify({ field, value }) });
  }
  assert.deepEqual(await api('projects/p/design/generate', {}), baseline);
  const ctx = context();
  const result = JSON.parse(execFileSync(process.execPath,
    ['skills/autoskill/scripts/design-cases.mjs', 'scripts/task-check/interval.json', '--context'],
    { input: JSON.stringify(ctx), encoding: 'utf8' }));
  assert.deepEqual(result.knowledge, { read: 4, eligible: 3, used: ['a','b'], adoption: 0.5 });
  const derived = result.rows.filter(r => r.knowledge_id);
  assert.deepEqual(derived.map(r => r.data.minutes), [15, 525602]);
  for (const row of derived) {
    const code = row.knowledge_id === 'a' ? 200 : 400;
    const saved = await api('tasks', { id: row.id, title: row.method, project_id: 'p',
      enabled: false, rule: { kind: 'interval', minutes: row.data.minutes } }, code);
    if (code === 200) assert.equal(saved.rule.minutes, 15);
    else assert.equal(saved.error, 'invalid_task_rule');
  }
  t.diagnostic(JSON.stringify(result.knowledge));
});

test('structured /design/generate reads live Markdown KB, deduplicates T06 usage events, and records adopted links', async t => {
  const { createServer } = await import('node:http');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { api, dir } = await start(t);
  await api('projects', { id: 'p', name: 'Live', base_url: 'http://127.0.0.1:9999' });

  // 404 on unknown project
  await api('projects/missing/design/generate', {}, 404);

  // Empty {} returns deterministic inventory_summary
  const emptyRes = await api('projects/p/design/generate', {});
  assert.equal(emptyRes.source, 'inventory_summary');
  assert.equal(emptyRes.total, 0);

  // Write authoritative Markdown file directly on disk (outside SQLite)
  const kbDir = join(dir, 'projects', 'p', 'knowledge', 'rules');
  mkdirSync(kbDir, { recursive: true });
  writeFileSync(
    join(kbDir, 'qty-rule.md'),
    '---\nid: qty-rule\ndoc_type: rule\nstatus: confirmed\nsource: manual\n---\n# Quantity Rule\n\nqty must be integer in [1, 10]\n',
    'utf8',
  );
  // Also upsert a structured design-example so anti-gaming hit detection records a real hit (not query-string inflation).
  await api('knowledge/upsert', {
    id: 'ex-qty-5',
    project_id: 'p',
    category: 'design-example',
    title: 'Qty example 3',
    content: '{"field":"qty","value":3}',
  });

  // Context CLI must refresh from disk Markdown
  const binary = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');
  const ctx = JSON.parse(execFileSync(binary, ['context', 'p', dir], { encoding: 'utf8' }));
  assert.equal(ctx.kb.some(k => k.id === 'qty-rule' || k.id === 'rules/qty-rule'), true);

  // Structured request with explicit design_task_id & period
  const payload = {
    design_task_id: 'dt-live-1',
    period: '2026-12',
    query: 'qty',
    rule_spec: {
      requirement_id: 'REQ-QTY-1',
      title: 'Quantity validation',
      input_domains: [{ name: 'qty', data_type: 'int', has_min: true, min_value: 1, has_max: true, max_value: 10 }],
      expected_outcomes: [
        { description: 'Accept valid qty', expected_source: 'confirmed_kb', confirmed: true, origin: 'manual' },
        { description: 'Reject out-of-range qty', expected_source: 'requirement', confirmed: true, origin: 'manual' },
      ],
      origin: 'manual',
      confirmed: true,
    },
  };
  const r1 = await api('projects/p/design/generate', payload);
  assert.equal(r1.ok, true);
  assert.equal(r1.source, 'rules_only');
  assert.equal(r1.design_task_id, 'dt-live-1');
  assert.equal(r1.period, '2026-12');
  assert.equal(r1.total, 8);
  assert.ok(r1.knowledge_refs.length >= 2);
  const hitRef = r1.knowledge_refs.find(r => r.knowledge_id === 'ex-qty-5');
  assert.ok(hitRef, 'expected ex-qty-5 in knowledge_refs');
  assert.ok(hitRef.snippet_id.startsWith('snip_'));
  assert.ok(hitRef.knowledge_version.startsWith('kb1:'));

  // Retry with identical design_task_id -> idempotent event_id PK, zero duplicate KU rows
  const r2 = await api('projects/p/design/generate', payload);
  assert.equal(r2.total, 8);

  // Save a case referencing the hit snippet -> records `adopted` row in autoskill_knowledge_usage
  await api('cases', {
    id: 'c-qty-1',
    project_id: 'p',
    title: 'Qty BVA 1',
    kind: 'api',
    api: { method: 'POST', url: '/api/orders', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: 'dt-live-1',
    period: '2026-12',
    knowledge_refs: [{
      knowledge_id: hitRef.knowledge_id,
      knowledge_version: hitRef.knowledge_version,
      snippet_id: hitRef.snippet_id,
    }],
  });

  const db = new DatabaseSync(join(dir, 'autoskill.db'), { readOnly: true });
  const kuRows = db.prepare('SELECT event_id, task_id, period, knowledge_id, knowledge_version, snippet_id, case_id, action_kind FROM autoskill_knowledge_usage WHERE task_id = ?').all('dt-live-1');
  db.close();
  const retRows = kuRows.filter(r => r.action_kind === 'retrieved');
  const hitRows = kuRows.filter(r => r.action_kind === 'hit');
  const adoRows = kuRows.filter(r => r.action_kind === 'adopted');
  assert.equal(retRows.length, 2);
  assert.equal(hitRows.length, 1);
  assert.equal(hitRows[0].knowledge_id, 'ex-qty-5');
  assert.equal(adoRows.length, 1);
  assert.equal(adoRows[0].case_id, 'c-qty-1');
  assert.equal(adoRows[0].snippet_id, hitRef.snippet_id);

  // Reject observed_response, unknown expected_source, plaintext secret, and jev.url query secrets
  await api('projects/p/design/generate', {
    rule_spec: { requirement_id: 'R', title: 'T', expected_outcomes: [{ description: 'x', expected_source: 'observed_response' }] },
  }, 400);
  await api('projects/p/design/generate', {
    rule_spec: { requirement_id: 'R', title: 'T', expected_outcomes: [{ description: 'x', expected_source: 'guessed' }] },
  }, 400);
  await api('settings', { jev: { url: 'https://jev.test/v1?api_key=leak-probe' } }, 400, 'PUT');
  void createServer;
});

test('intranet AI mode supports verified ai_assisted extraction and falls back cleanly on every failure mode', async t => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  let mockMode = 'ok';
  const mockServer = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (mockMode === 'timeout') {
        setTimeout(() => {
          try { res.writeHead(200); res.end('{}'); } catch {}
        }, 1200);
        return;
      }
      if (mockMode === 'redirect') {
        res.writeHead(302, { Location: 'https://api.openai.com/v1/chat/completions' });
        res.end('');
        return;
      }
      if (mockMode === 'http500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":"boom"}');
        return;
      }
      if (mockMode === 'malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (mockMode === 'bad_cite') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            rule_spec: { requirement_id: 'REQ-AI', title: 'Qty', expected_outcomes: [{ description: 'ok', expected_source: 'spec' }] },
            knowledge_refs: [{ knowledge_id: 'ghost-id', knowledge_version: 'kb1:000', snippet_id: 'snip_ghost' }],
          }) } }],
        }));
        return;
      }
      if (mockMode === 'secret') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            rule_spec: { requirement_id: 'REQ-AI', title: 'api_key=sk-live-supersecret999', expected_outcomes: [{ description: 'ok', expected_source: 'spec' }] },
            knowledge_refs: [],
          }) } }],
        }));
        return;
      }
      if (mockMode === 'obs') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            rule_spec: { requirement_id: 'REQ-AI', title: 'Obs', expected_outcomes: [{ description: 'ok', expected_source: 'observed_response' }] },
            knowledge_refs: [],
          }) } }],
        }));
        return;
      }
      // Valid extraction citing exact snippet metadata echoed in prompt
      const mId = body.match(/knowledge_id=([^\s\\]+)/);
      const mVer = body.match(/knowledge_version=([^\s\\]+)/);
      const mSnip = body.match(/snippet_id=([^\s\\]+)/);
      const refs = mId && mVer && mSnip ? [{ knowledge_id: mId[1], knowledge_version: mVer[1], snippet_id: mSnip[1] }] : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          rule_spec: {
            requirement_id: 'REQ-AI-OK',
            title: 'AI extracted qty rule',
            input_domains: [{ name: 'qty', data_type: 'int', has_min: true, min_value: 2, has_max: true, max_value: 8 }],
            expected_outcomes: [{ description: 'Valid qty accepted', expected_source: 'confirmed_kb', confirmed: true, origin: 'manual' }],
            origin: 'manual',
            confirmed: true,
          },
          knowledge_refs: refs,
          preconditions: ['user_logged_in'],
        }) } }],
      }));
    });
  });
  await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  const dataDir = mkdtempSync(join(tmpdir(), 'autoskill-t05-ai-'));
  const token = 't05-ai-token-0123456789abcdef0123';
  const binary = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');

  async function runServerWithAi(baseUrl, timeoutMs = 400) {
    const child = spawn(binary, ['serve', '0', '0', dataDir], {
      env: {
        ...process.env,
        AUTOSKILL_DATA_DIR: dataDir,
        AUTOSKILL_HOST_TOKEN: token,
        AUTOSKILL_AI_MODE: 'intranet_openai',
        AUTOSKILL_AI_BASE_URL: baseUrl,
        AUTOSKILL_AI_MODEL: 'local-test',
        AUTOSKILL_AI_TIMEOUT_MS: String(timeoutMs),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const port = await new Promise((done, reject) => {
      let buf = '';
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        for (const line of buf.split('\n')) {
          if (line.trim().startsWith('{')) {
            try {
              const evt = JSON.parse(line.trim());
              if (evt.event === 'listening' && evt.port) { done(evt.port); return; }
            } catch {}
          }
        }
      });
      child.on('exit', c => reject(new Error(`server exited ${c}`)));
    });
    const post = async (path, payload) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: await res.json() };
    };
    return { child, post };
  }

  try {
    mkdirSync(join(dataDir, 'projects', 'p1', 'knowledge', 'rules'), { recursive: true });
    writeFileSync(join(dataDir, 'projects', 'p1', 'knowledge', 'rules', 'r.md'), '---\nid: r\ndoc_type: rule\nstatus: confirmed\nsource: manual\n---\nqty 2..8\n', 'utf8');

    const { child, post } = await runServerWithAi(`http://127.0.0.1:${mockPort}`, 400);
    await post('/api/projects', { id: 'p1', name: 'AI', base_url: 'http://127.0.0.1:9999' });

    const reqBody = {
      prompt: 'qty between 2 and 8',
      query: 'qty',
      int_spec: { field: 'qty', min: 1, max: 10, accept: 'ok', reject: 'err', rule_source: 'REQ-FALLBACK' },
    };

    mockMode = 'ok';
    const rOk = await post('/api/projects/p1/design/generate', { prompt: 'qty between 2 and 8', query: 'qty', design_task_id: 'dt-ai-ok' });
    assert.equal(rOk.status, 200);
    assert.equal(rOk.body.source, 'ai_assisted');
    assert.equal(rOk.body.fallback_reason, '');
    assert.equal(rOk.body.knowledge_refs.length, 1);
    assert.equal(rOk.body.total, 7);

    for (const [mode, expectedReason] of [
      ['bad_cite', 'ai_citation_invalid'],
      ['redirect', 'ai_url_rejected'],
      ['http500', 'ai_http_error'],
      ['malformed', 'ai_malformed_json'],
      ['secret', 'ai_secret_rejected'],
      ['obs', 'ai_rule_validation_failed'],
      ['timeout', 'ai_timeout'],
    ]) {
      mockMode = mode;
      const r = await post('/api/projects/p1/design/generate', { ...reqBody, design_task_id: `dt-${mode}` });
      assert.equal(r.status, 200, `mode=${mode}`);
      assert.equal(r.body.source, 'rules_fallback', `mode=${mode}`);
      assert.equal(r.body.fallback_reason, expectedReason, `mode=${mode}`);
      assert.equal(r.body.total, 7, `mode=${mode}`);
    }
    child.kill('SIGTERM');

    // Public host rejected pre-connect -> ai_url_rejected
    const sPub = await runServerWithAi('https://api.openai.com', 400);
    const rPub = await sPub.post('/api/projects/p1/design/generate', { ...reqBody, design_task_id: 'dt-pub' });
    assert.equal(rPub.body.source, 'rules_fallback');
    assert.equal(rPub.body.fallback_reason, 'ai_url_rejected');
    sPub.child.kill('SIGTERM');

    // Closed loopback port -> ai_unreachable
    const sDown = await runServerWithAi('http://127.0.0.1:1', 400);
    const rDown = await sDown.post('/api/projects/p1/design/generate', { ...reqBody, design_task_id: 'dt-down' });
    assert.equal(rDown.body.source, 'rules_fallback');
    assert.equal(rDown.body.fallback_reason, 'ai_unreachable');
    sDown.child.kill('SIGTERM');
  } finally {
    mockServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
