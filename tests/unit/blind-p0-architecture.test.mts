import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const moduleUrl = (relPath: string): string => pathToFileURL(join(REPO_ROOT, relPath)).href;

const TARGET_SEMANTICS = await import(
  moduleUrl('skills/autoskill/app/autoskill/core/target-semantics.mts')
);
const TRANSPORT = await import(
  moduleUrl('skills/autoskill/app/autoskill/recorder/transport.mts')
);
const CAPTURE = await import(
  moduleUrl('skills/autoskill/app/autoskill/recorder/capture.mts')
);
const NETWORK_EVIDENCE = await import(
  moduleUrl('skills/autoskill/app/autoskill/recorder/network-evidence.mts')
);
const UI = await import(
  moduleUrl('skills/autoskill/app/autoskill/replay/ui.mts')
);
const COVERAGE = await import(
  moduleUrl('skills/autoskill/app/autoskill/coverage.mts')
);
const OBLIGATIONS = await import(
  moduleUrl('skills/autoskill/app/autoskill/coverage/obligations.mts')
);
const COMPLETION_GATE = await import(
  moduleUrl('skills/autoskill/app/autoskill/testing/completion-gate.mts')
);
const CONTEXT_BUDGET = await import(
  moduleUrl('plugin/context-budget.mts')
);
const HOST_ADAPTER = await import(
  moduleUrl('plugin/host-adapter.mts')
);
const HOST_OPS = await import(
  moduleUrl('plugin/host-operations.mts')
);
const HOST_TOOLS = await import(
  moduleUrl('plugin/host-tools.mts')
);

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-blind-qa-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

async function waitFor<T>(predicate: () => T | Promise<T>, { timeoutMs = 6000, intervalMs = 25 } = {}): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val as NonNullable<T>;
    await delay(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

// ---------------------------------------------------------------------------
// 1. target-semantics.mjs & consumer wiring
// ---------------------------------------------------------------------------

void test('target-semantics: isSensitiveInputSpec masks password, OTP, and cc-* inputs only', () => {
  const { isSensitiveInputSpec } = TARGET_SEMANTICS;
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'password' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'input', type: 'PASSWORD' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'text', autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'text', autocomplete: 'cc-number' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'text', autocomplete: 'cc-csc' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'text', autocomplete: 'current-password' }), true);
  assert.equal(isSensitiveInputSpec({ tagName: 'INPUT', type: 'text', autocomplete: 'username' }), false);
  assert.equal(isSensitiveInputSpec({ tagName: 'TEXTAREA', type: 'password', autocomplete: 'cc-number' }), false);
  assert.equal(isSensitiveInputSpec({ tagName: 'DIV', autocomplete: 'one-time-code' }), false);
  assert.equal(isSensitiveInputSpec({}), false);
});

void test('target-semantics: READ_FORM_CONTROL_VALUE_FN handles sensitive inputs, checkbox, radio, select, and text', () => {
  const fn = TARGET_SEMANTICS.READ_FORM_CONTROL_VALUE_FN;
  const compiledFromExpr = new Function(`return ${TARGET_SEMANTICS.readFormControlValueExpr}`)();

  const cases = [
    [{ tagName: 'INPUT', type: 'password', value: 's3cr3t' }, ''],
    [{ tagName: 'INPUT', type: 'text', autocomplete: 'one-time-code', value: '123456' }, ''],
    [{ tagName: 'INPUT', type: 'text', getAttribute: (k: string) => (k === 'autocomplete' ? 'cc-number' : ''), value: '4111' }, ''],
    [{ tagName: 'INPUT', type: 'checkbox', checked: true, value: 'on' }, 'true'],
    [{ tagName: 'INPUT', type: 'checkbox', checked: false, value: 'on' }, 'false'],
    [{ tagName: 'INPUT', type: 'radio', checked: true, value: 'yes' }, 'true'],
    [{ tagName: 'INPUT', type: 'radio', checked: false, value: 'no' }, 'false'],
    [{ tagName: 'INPUT', type: 'text', value: 'hello' }, 'hello'],
    [{ tagName: 'TEXTAREA', value: 'multiline' }, 'multiline'],
    [
      {
        tagName: 'SELECT',
        value: 'us',
        selectedIndex: 1,
        options: [{ textContent: 'China', value: 'cn' }, { textContent: 'United States', value: 'us' }],
        selectedOptions: [{ textContent: 'United States', value: 'us' }],
        innerText: 'China\nUnited States',
      },
      'United States',
    ],
    [
      {
        tagName: 'SELECT',
        value: 'a,b',
        selectedOptions: [{ textContent: 'Alpha' }, { label: 'Beta' }],
      },
      'Alpha, Beta',
    ],
    [
      {
        tagName: 'SELECT',
        value: 'fallback',
        selectedIndex: -1,
        options: [],
        selectedOptions: [],
      },
      'fallback',
    ],
  ];

  for (const [el, expected] of cases) {
    assert.equal(fn(el, ''), expected);
    assert.equal(compiledFromExpr(el, ''), expected);
  }
  // Respects non-empty fallbackText on non-SELECT elements
  assert.equal(fn({ tagName: 'INPUT', type: 'password', value: 'secret' }, 'Masked Label'), 'Masked Label');
});

void test('target-semantics: normalizeBareRefToken and isNestedRef handle bare, nested, and unknown refs', () => {
  const { normalizeBareRefToken, isNestedRef, BARE_REF_RE, AT_REF_RE } = TARGET_SEMANTICS;
  const protoRefs = Object.create({ e9: { role: 'button', locators: ['css=x'] } });
  const refs = {
    e1: { role: 'button' },
    f1e2: { role: 'textbox', locators: ['iframe >> input'] },
  };

  assert.equal(BARE_REF_RE.test('e1'), true);
  assert.equal(BARE_REF_RE.test('f2e10'), true);
  assert.equal(BARE_REF_RE.test('@e1'), false);
  assert.equal(AT_REF_RE.test('@e1'), true);
  assert.equal(AT_REF_RE.test('@f2e10'), true);
  assert.equal(AT_REF_RE.test('e1'), false);

  assert.equal(normalizeBareRefToken(refs, 'e1'), '@e1');
  assert.equal(normalizeBareRefToken(refs, 'f1e2'), '@f1e2');
  assert.equal(normalizeBareRefToken(refs, 'e99'), 'e99');
  assert.equal(normalizeBareRefToken(refs, '@e1'), '@e1');
  assert.equal(normalizeBareRefToken(null, 'e1'), 'e1');
  assert.equal(normalizeBareRefToken(protoRefs, 'e9'), 'e9');

  assert.equal(isNestedRef(refs, '@f1e2'), true);
  assert.equal(isNestedRef(refs, '@e1'), false);
  assert.equal(isNestedRef(refs, 'f1e2'), false);
  assert.equal(isNestedRef(refs, '@missing'), false);
  assert.equal(isNestedRef(protoRefs, '@e9'), false);
});

void test('target-semantics: consumers import shared helpers from core/target-semantics.mts', () => {
  const consumers: Array<[string, string[]]> = [
    ['skills/autoskill/app/autoskill/recorder/page-actions.mts', ['AT_REF_RE', 'BARE_REF_RE', 'READ_FORM_CONTROL_VALUE_FN']],
    ['skills/autoskill/app/autoskill/recorder/session-locators.mts', ['AT_REF_RE', 'normalizeBareRefToken']],
    ['skills/autoskill/app/autoskill/replay/playwright-driver.mts', ['READ_FORM_CONTROL_VALUE_FN']],
    ['skills/autoskill/app/autoskill/replay/codegen.mts', ['readFormControlValueExpr']],
    ['skills/autoskill/app/autoskill/server/app.mts', ['isNestedRef']],
  ];
  for (const [relPath, symbols] of consumers) {
    const src = readFileSync(join(REPO_ROOT, relPath), 'utf8');
    assert.match(src, /from\s+['"]\.\.\/core\/target-semantics\.mts['"]/, `${relPath} should import target-semantics.mts`);
    for (const sym of symbols) {
      assert.match(src, new RegExp(`\\b${sym}\\b`), `${relPath} should reference ${sym}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. recorder/controller.mjs, agent.mjs, transport.mjs TCP IPC auth & port-0
// ---------------------------------------------------------------------------

void test('recorder TCP IPC: direct port-0 bind writes 0o600 owner.json, enforces authToken, accepts valid token', async () => {
  await withTempDir(async (tempHome) => {
    const sessionName = `blind-qa-${Date.now()}`;
    const token = randomBytes(32).toString('hex');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(tempHome, '.local', 'browser-control'), { recursive: true, mode: 0o700 });
    const controllerPath = join(REPO_ROOT, 'skills/autoskill/app/autoskill/recorder/controller.mts');
    const child = spawn(process.execPath, [controllerPath, sessionName, 'tcp://127.0.0.1:0'], {
      env: {
        ...process.env,
        AUTOSKILL_WORKSPACE: tempHome,
        AUTOSKILL_IPC_TOKEN: token,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });

    try {
      const ownerPath = await waitFor(() => {
        // Locate <session>.owner.json anywhere under tempHome
        const stack = [tempHome];
        while (stack.length) {
          const dir = stack.pop();
          if (!dir) continue;
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.name === `${sessionName}.owner.json`) return full;
          }
        }
        return null;
      });

      const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
      assert.match(owner.endpoint, /^tcp:\/\/127\.0\.0\.1:[1-9]\d*$/);
      assert.equal(owner.token, token);

      if (process.platform !== 'win32') {
        const mode = statSync(ownerPath).mode & 0o777;
        assert.equal(mode, 0o600, `Expected owner.json mode 0o600, got 0o${mode.toString(8)}`);
      }

      // Missing token rejected
      const missingRes = await TRANSPORT.exchange({
        endpoint: owner.endpoint,
        request: { args: ['exploration', 'transitions'], deadline: Date.now() + 5000 },
      });
      assert.match(String(missingRes.error || ''), /未经授权/);

      // Wrong token (different length) rejected
      const shortWrongRes = await TRANSPORT.exchange({
        endpoint: owner.endpoint,
        authToken: 'wrong',
        request: { args: ['exploration', 'transitions'], deadline: Date.now() + 5000 },
      });
      assert.match(String(shortWrongRes.error || ''), /未经授权/);

      // Wrong token (same length) rejected
      const sameLenWrong = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
      const wrongRes = await TRANSPORT.exchange({
        endpoint: owner.endpoint,
        authToken: sameLenWrong,
        request: { args: ['exploration', 'transitions'], deadline: Date.now() + 5000 },
      });
      assert.match(String(wrongRes.error || ''), /未经授权/);

      // Valid token accepted
      const okRes = await TRANSPORT.exchange({
        endpoint: owner.endpoint,
        authToken: token,
        request: { args: ['exploration', 'transitions'], deadline: Date.now() + 5000 },
      });
      assert.equal(okRes.error, undefined);
      assert.deepEqual(okRes.data, { transitions: [] });

      // Close cleanly
      const closeRes = await TRANSPORT.exchange({
        endpoint: owner.endpoint,
        authToken: token,
        request: { args: ['close'], deadline: Date.now() + 5000 },
      });
      assert.equal(closeRes.error, undefined);
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      await delay(100);
    }
    assert.equal(stderr.trim(), '');
  });
});

// ---------------------------------------------------------------------------
// 3. recorder/capture.mjs & network-evidence.mjs
// ---------------------------------------------------------------------------

void test('capture.Observer: chunked buffering (buffered prepend vs append), truncation flags, binary sha256, atomic ready.json', async () => {
  await withTempDir(async (dir) => {
    const obs = new CAPTURE.Observer('', dir, 'tok-1', { connect: false });

    // Atomic ready.json via Network.enable reply
    obs.receive({
      method: 'Target.attachedToTarget',
      params: { sessionId: 's1', targetInfo: { type: 'page', targetId: 't1' } },
    });
    const enableId = [...obs.pending.entries()].find(([, v]) => v[0] === 'Network.enable')[0];
    obs.receive({ id: enableId, result: {} });
    const readyPath = join(dir, 'ready.json');
    assert.equal(existsSync(readyPath), true);
    assert.equal(existsSync(`${readyPath}.tmp`), false);
    assert.deepEqual(JSON.parse(readFileSync(readyPath, 'utf8')), { token: 'tok-1', ready: true });

    // Small complete text response with buffered prefix + appended chunk
    obs.receive({
      sessionId: 's1',
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/api/items', headers: {} },
      },
    });
    obs.receive({
      sessionId: 's1',
      method: 'Network.responseReceived',
      params: { requestId: 'r1', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} } },
    });
    const entry1 = obs.entries.at(-1);
    obs._data(entry1, Buffer.from('"world"}').toString('base64'), { buffered: false });
    obs._data(entry1, Buffer.from('{"hello":').toString('base64'), { buffered: true });
    obs.receive({ sessionId: 's1', method: 'Network.loadingFinished', params: { requestId: 'r1' } });

    // Oversized text response (> 256 KiB) must be truncated with _body_complete = false
    const bigText = 'A'.repeat(300 * 1024);
    obs.receive({
      sessionId: 's1',
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r2',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/api/big', headers: {} },
      },
    });
    obs.receive({
      sessionId: 's1',
      method: 'Network.responseReceived',
      params: { requestId: 'r2', response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} } },
    });
    const entry2 = obs.entries.at(-1);
    obs._data(entry2, Buffer.from(bigText).toString('base64'));
    obs.receive({ sessionId: 's1', method: 'Network.loadingFinished', params: { requestId: 'r2' } });

    // Binary response sets omitted_binary and sha256
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    obs.receive({
      sessionId: 's1',
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r3',
        type: 'Image',
        request: { method: 'GET', url: 'https://example.test/logo.png', headers: {} },
      },
    });
    obs.receive({
      sessionId: 's1',
      method: 'Network.responseReceived',
      params: { requestId: 'r3', response: { status: 200, statusText: 'OK', mimeType: 'image/png', headers: {} } },
    });
    const entry3 = obs.entries.at(-1);
    obs._data(entry3, bin.toString('base64'));
    obs.receive({ sessionId: 's1', method: 'Network.loadingFinished', params: { requestId: 'r3' } });

    // Unfinished text response has _body_complete = false
    obs.receive({
      sessionId: 's1',
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r4',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/api/pending', headers: {} },
      },
    });
    obs.receive({
      sessionId: 's1',
      method: 'Network.responseReceived',
      params: { requestId: 'r4', response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} } },
    });
    obs._data(obs.entries.at(-1), Buffer.from('partial').toString('base64'));

    const finished = obs.finish();
    assert.equal(finished.available, true);

    assert.equal(entry1.response.content.text, '{"hello":"world"}');
    assert.equal(entry1._body_complete, true);

    assert.equal(entry2.response.content.truncated, true);
    assert.equal(entry2.response.content.original_size, 300 * 1024);
    assert.equal(entry2._body_complete, false);

    assert.equal(entry3.response.content.omitted_binary, true);
    assert.equal(entry3.response.content.sha256, createHash('sha256').update(bin).digest('hex'));
    assert.equal(entry3._body_complete, true);

    assert.equal(obs.entries[3]._body_complete, false);
  });
});

void test('network-evidence.compilerSource: HAR backfill preserves omitted_binary/sha256 and fills empty CDP body', () => {
  const har = {
    log: {
      entries: [
        {
          startedDateTime: '2026-12-18T10:00:00.000Z',
          request: { method: 'GET', url: 'https://example.test/bin' },
          response: { status: 200, content: { mimeType: 'image/png', text: 'SHOULD_NOT_OVERWRITE' } },
        },
        {
          startedDateTime: '2026-12-18T10:00:01.000Z',
          request: { method: 'GET', url: 'https://example.test/hash-only' },
          response: { status: 200, content: { mimeType: 'application/octet-stream', text: 'SHOULD_NOT_OVERWRITE_2' } },
        },
        {
          startedDateTime: '2026-12-18T10:00:02.000Z',
          request: { method: 'GET', url: 'https://example.test/empty' },
          response: { status: 200, content: { mimeType: 'application/json', text: '{"from":"har"}' } },
        },
      ],
    },
  };
  const evidence = {
    entries: [
      {
        startedDateTime: '2026-12-18T10:00:00.000Z',
        request: { method: 'GET', url: 'https://example.test/bin' },
        response: { status: 200, content: { mimeType: 'image/png', omitted_binary: true, sha256: 'abc123' } },
        _body_complete: true,
      },
      {
        startedDateTime: '2026-12-18T10:00:01.000Z',
        request: { method: 'GET', url: 'https://example.test/hash-only' },
        response: { status: 200, content: { mimeType: 'application/octet-stream', sha256: 'def456' } },
        _body_complete: true,
      },
      {
        startedDateTime: '2026-12-18T10:00:02.000Z',
        request: { method: 'GET', url: 'https://example.test/empty' },
        response: { status: 200, content: { mimeType: 'application/json' } },
        _body_complete: false,
      },
    ],
  };

  const merged = NETWORK_EVIDENCE.compilerSource(har, evidence);
  assert.equal(merged.log.entries.length, 3);
  assert.equal(merged.log.entries[0].response.content.omitted_binary, true);
  assert.equal(merged.log.entries[0].response.content.sha256, 'abc123');
  assert.equal(merged.log.entries[0].response.content.text, undefined);

  assert.equal(merged.log.entries[1].response.content.sha256, 'def456');
  assert.equal(merged.log.entries[1].response.content.text, undefined);

  assert.equal(merged.log.entries[2].response.content.text, '{"from":"har"}');
  assert.equal(merged.log.entries[2]._body_source, 'har');
  assert.equal(merged.log.entries[2]._body_complete, null);
});

// ---------------------------------------------------------------------------
// 4. replay/ui.mjs & runner.mjs
// ---------------------------------------------------------------------------

void test('replay/ui.evaluate: not_contains fails safely when driver read is truncated', async () => {
  const truncatedAbsent = {
    lastReadTruncated: true,
    count: async () => 1,
    read: async () => 'safe text without forbidden marker',
  };
  const [passed1, detail1] = await UI.evaluate(
    truncatedAbsent,
    { assertion: 'not_contains', expected: 'ERROR_TOKEN' },
    'body',
  );
  assert.equal(passed1, false);
  assert.match(String(detail1), /截断/);

  const truncatedPresent = {
    lastReadTruncated: true,
    count: async () => 1,
    read: async () => 'contains ERROR_TOKEN here',
  };
  const [passed2, detail2] = await UI.evaluate(
    truncatedPresent,
    { assertion: 'not_contains', expected: 'ERROR_TOKEN' },
    'body',
  );
  assert.equal(passed2, false);
  assert.equal(detail2, 'contains ERROR_TOKEN here');

  const completeAbsent = {
    lastReadTruncated: false,
    count: async () => 1,
    read: async () => 'clean complete text',
  };
  const [passed3, detail3] = await UI.evaluate(
    completeAbsent,
    { assertion: 'not_contains', expected: 'ERROR_TOKEN' },
    'body',
  );
  assert.equal(passed3, true);
  assert.equal(detail3, 'clean complete text');
});

void test('runner.mts: safeSerializeBody, closeDriverBounded, and execute() iteration bound contracts', async () => {
  const { safeSerializeBody, closeDriverBounded } = await import(
    moduleUrl('skills/autoskill/app/autoskill/runner-lifecycle.mts')
  );
  const runnerExecSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/runner-execute.mts'), 'utf8');

  const circular: { name: string; self?: unknown } = { name: 'loop' };
  circular.self = circular;
  assert.equal(safeSerializeBody('raw-str'), 'raw-str');
  assert.equal(safeSerializeBody({ ok: 1 }), '{"ok":1}');
  assert.equal(safeSerializeBody(circular), '[object Object]');
  assert.equal(safeSerializeBody({ n: 123n }), '[object Object]');
  assert.equal(safeSerializeBody(123n), '123');
  assert.equal(
    safeSerializeBody({
      toJSON() { throw new Error('json boom'); },
      toString() { throw new Error('str boom'); },
    }),
    '[unserializable]',
  );

  // Test closeDriverBounded pool slot release on failure and timeout
  const failSlot = { busy: true, lastUsed: 0, handles: [{ unrefCalled: false, unref() { this.unrefCalled = true; } }] };
  const failDriver = {
    isPooledBrowser: true,
    _pooledSlot: failSlot,
    close: async () => { throw new Error('close failure'); },
  };
  await closeDriverBounded(failDriver, 100);
  assert.equal(failSlot.busy, false);
  assert.equal(failSlot.handles[0]?.unrefCalled, true);
  assert.equal(failDriver._pooledSlot, null);

  let releaseHang!: () => void;
  const timeoutSlot = { busy: true, lastUsed: 0, handles: [{ unrefCalled: false, unref() { this.unrefCalled = true; } }] };
  const hangDriver = {
    isPooledBrowser: true,
    _pooledSlot: timeoutSlot,
    close: () => new Promise<void>((resolve) => { releaseHang = resolve; }),
  };
  await closeDriverBounded(hangDriver, 30);
  // While close() is still in flight after timeout, keep the pooled slot busy to prevent concurrent reuse.
  assert.equal(timeoutSlot.busy, true);
  assert.equal(hangDriver._pooledSlot, timeoutSlot);
  releaseHang();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(timeoutSlot.busy, false);
  assert.equal(timeoutSlot.handles[0]?.unrefCalled, true);
  assert.equal(hangDriver._pooledSlot, null);

  // Verify execute() has an explicit iteration bound driven by AUTOSKILL_MAX_EXECUTE_ATTEMPTS
  assert.match(runnerExecSrc, /AUTOSKILL_MAX_EXECUTE_ATTEMPTS/);
  assert.match(runnerExecSrc, /for \(let attemptCount = 0; attemptCount < maxAttempts; attemptCount \+= 1\)/);
  assert.match(runnerExecSrc, /超过最大重试次数/);
});

// ---------------------------------------------------------------------------
// 5. coverage.mjs, coverage/obligations.mjs, testing/completion-gate.mjs, plan.mjs
// ---------------------------------------------------------------------------

void test('coverage.mjs & obligations.mjs: alias parity and evaluate() with omitted outOfScope', () => {
  assert.equal(COVERAGE.normalizeFeatureKind('textbox'), OBLIGATIONS.FEATURE_KIND_MAP.textbox);
  assert.equal(COVERAGE.normalizeFeatureKind('checkbox'), OBLIGATIONS.FEATURE_KIND_MAP.checkbox);
  assert.equal(COVERAGE.normalizeFeatureKind('下拉'), 'enum');
  assert.equal(COVERAGE.normalizeScenarioType('happy_path'), OBLIGATIONS.SCENARIO_TYPE_MAP.happy_path);
  assert.equal(COVERAGE.normalizeScenarioType('bva'), '边界');
  assert.equal(COVERAGE.normalizeScenarioType('reject'), '无效');

  const design = {
    features: [
      {
        id: 'F01',
        module: 'Auth',
        name: 'Login',
        kind: 'action',
        scenarios: [
          { id: 'F01-S1', type: '成功', name: 'Login succeeds' },
          { id: 'F01-S2', type: '失败', name: 'Login fails' },
        ],
      },
    ],
    cases: [
      { id: 'TC-001', scenario: 'F01-S1', title: 'Login ok' },
      { id: 'TC-002', scenario: 'F01-S2', title: 'Login bad password' },
    ],
    out_of_scope: [{ target: 'F99', reason: '第三阶段实现' }],
  };

  // Omitting outOfScope must not throw and should preserve design.out_of_scope
  const report = COVERAGE.evaluate(design);
  assert.equal(report.measured, true);
  assert.equal(typeof report.feature_coverage, 'number');
  assert.equal(typeof report.scenario_coverage, 'number');
  assert.equal(report.feature_coverage, 1);
  assert.equal(report.scenario_coverage, 1);

  // strictStructure rejects legacy bare array
  assert.throws(
    () => COVERAGE.normalizeDesign([{ title: 'legacy' }], { strictStructure: true }),
    /三级结构/,
  );

  // plan-writer.mts strictStructure error includes design blockers (plan.mts is a re-export facade)
  const planSrc = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/plan-writer.mts'), 'utf8');
  assert.match(planSrc, /coverageReport\.gates\?\.design\?\.blockers/);
  assert.match(planSrc, /for \(const blocker of designBlockers\)/);
});

void test('testing/completion-gate.mjs: BLOCKED is not counted as covered for features/boundaries, but marks permission items', () => {
  const gate = COMPLETION_GATE.evaluateCompletionGate({
    discoveredFeatures: [
      { id: 'F-PASS', status: 'pass' },
      { id: 'F-BLOCKED', status: 'blocked' },
      { id: 'F-OOS', out_of_scope: true },
    ],
    mandatoryBoundaries: [
      { id: 'B-BLOCKED', status: '阻塞' },
    ],
    permissionItems: [
      { id: 'PERM-OK', status: 'blocked' },
      { id: 'PERM-UNMARKED', status: 'pending' },
    ],
  });
  assert.equal(gate.can_complete, false);
  assert.deepEqual(gate.summary.untested_features, ['F-BLOCKED', 'B-BLOCKED']);
  assert.deepEqual(gate.summary.unmarked_permission_items, ['PERM-UNMARKED']);
  assert.ok(gate.blocker_codes.includes('UNTESTED_FEATURES_OR_BOUNDARIES'));
  assert.ok(gate.blocker_codes.includes('UNMARKED_PERMISSION_BLOCKERS'));
});

// ---------------------------------------------------------------------------
// 6. plugin/context-budget, host-adapter, host-operations, host-tools
// ---------------------------------------------------------------------------

void test('plugin/context-budget.mts: boundJson handles Date, Error, Map, Set, URL, RegExp, and circular refs', () => {
  const d = new Date('2026-12-18T12:00:00.000Z');
  const invalidDate = new Date('invalid');
  const err = new Error('something broke');
  const map = new Map([['k1', 'v1']]);
  const set = new Set(['a', 'b']);
  const url = new URL('https://example.test/path?q=1');
  const re = /abc/i;
  const circ: { label: string; self?: unknown } = { label: 'root' };
  circ.self = circ;

  const out = JSON.parse(
    CONTEXT_BUDGET.boundJson({ d, invalidDate, err, map, set, url, re, circ }, 4000),
  );
  assert.equal(out.d, '2026-12-18T12:00:00.000Z');
  assert.equal(out.invalidDate, null);
  assert.deepEqual(out.err, { name: 'Error', message: 'something broke' });
  assert.deepEqual(out.map, [['k1', 'v1']]);
  assert.deepEqual(out.set, ['a', 'b']);
  assert.equal(out.url, 'https://example.test/path?q=1');
  assert.equal(out.re, '/abc/i');
  assert.equal(out.circ.self, '[Circular]');
});

void test('plugin/host-adapter.mts: poll() stops cleanly on malformed next_offset', async () => {
  const malformedValues = ['50', NaN, Infinity, 0, -5, null, undefined];
  for (const badNext of malformedValues) {
    let calls = 0;
    const adapter = new HOST_ADAPTER.HostAdapter(
      { controller: {}, sessions: { flush: async () => true }, logger: {} },
      { workspace: '/tmp/autoskill-blind-qa-adapter', origin: 'http://127.0.0.1:0' },
      {
        fetch: async () => {
          calls += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ items: [], has_more: true, next_offset: badNext }),
          };
        },
      },
    );
    await adapter.poll();
    assert.equal(calls, 1, `Expected poll() to stop after 1 request for next_offset=${String(badNext)}`);
  }
});

void test('plugin/host-operations.mts: workflowReceiptScope, coverage.gaps POST route, knowledge.upsert scope', () => {
  assert.equal(
    HOST_OPS.workflowReceiptScope({ host: 'dsh', host_session_id: 's1' }),
    JSON.stringify(['dsh', 's1']),
  );
  assert.equal(
    HOST_OPS.workflowReceiptScope({ host: 'dsh', host_session_id: 's1', agent_id: 'main' }),
    JSON.stringify(['dsh', 's1']),
  );
  assert.equal(
    HOST_OPS.workflowReceiptScope({ host: 'dsh', host_session_id: 's1', agent_id: 'worker-2' }),
    JSON.stringify(['dsh', 's1', 'worker-2']),
  );

  const identity = { host: 'dsh', host_session_id: 's1', project_id: 'proj-1', agent_id: 'worker-2' };
  const gapsRoute = HOST_OPS.taskRoute('coverage.gaps', { priority: 'P0' }, identity, 'req-1');
  assert.equal(gapsRoute.method, 'POST');
  assert.match(gapsRoute.path, /^\/api\/projects\/proj-1\/coverage\/gaps/);

  const kbRoute = HOST_OPS.taskRoute(
    'knowledge.upsert',
    { file: 'quirks.md', title: 'T', content: 'C' },
    identity,
    'req-2',
  );
  assert.equal(kbRoute.method, 'POST');
  assert.equal(kbRoute.path, '/api/knowledge/upsert');

  const kbReceipt = HOST_OPS.receiptQuery({
    operation: 'knowledge.upsert',
    identity,
    request_id: 'req-2',
  });
  assert.equal(kbReceipt.kind, 'workflow');
  assert.equal(kbReceipt.scope, JSON.stringify(['dsh', 's1', 'worker-2']));

  // coverage.gaps is read-only so receiptQuery returns null
  assert.equal(
    HOST_OPS.receiptQuery({ operation: 'coverage.gaps', identity, request_id: 'req-1' }),
    null,
  );
});

void test('plugin/host-tools.mts: high_value_missing_gaps falls back to qa_depth_audit.high_value_missing_gaps', async () => {
  const mockService = {
    task: async () => ({
      ok: true,
      version: 1,
      operation: 'coverage.gaps',
      request_id: 'gap-1',
      data: {
        gaps: Array.from({ length: 40 }, (_, i) => ({
          id: `G${i + 1}`,
          priority: 'P0',
          reason: 'x'.repeat(120),
        })),
        qa_depth_audit: {
          passed: false,
          threshold: 0.8,
          summary: 'depth gap',
          high_value_missing_gaps: [
            { priority: 'P0', route_pattern: '/orders', dimension: 'validation', gap_type: 'missing', reason: 'no negative case' },
          ],
        },
      },
    }),
  };
  const defs = HOST_TOOLS.toolDefinitions(mockService, {});
  const taskTool = defs.find((d: { name?: string }) => d.name === 'autoskill_task');
  assert.ok(taskTool, 'autoskill_task tool definition must exist');
  const taskArgs = { operation: 'coverage.gaps', request_id: 'gap-1', payload: {} };
  const raw = await taskTool.execute(taskArgs, { agent: {} });
  const renderedBlocks = taskTool.output.render(taskArgs, raw);
  const renderedText = renderedBlocks[0]?.text ?? '';
  const parsed = JSON.parse(renderedText);
  const gapsList = parsed.high_value_missing_gaps ?? parsed.data?.high_value_missing_gaps;
  assert.ok(Array.isArray(gapsList), `Expected high_value_missing_gaps array in ${renderedText.slice(0, 300)}`);
  assert.equal(gapsList.length, 1);
  assert.equal(gapsList[0].route_pattern, '/orders');
});

// ---------------------------------------------------------------------------
// 7. server/project-materials.mjs & server/app.mjs
// ---------------------------------------------------------------------------

void test('server/project-materials.mjs & app.mjs: /api/shares/upload 413 size limit and center role loopback guard', () => {
  const materialsSrc = readFileSync(
    join(REPO_ROOT, 'skills/autoskill/app/autoskill/server/project-materials.mts'),
    'utf8',
  );
  assert.match(materialsSrc, /MAX_SHARE_UPLOAD_BYTES\s*=\s*50\s*\*\s*1024\s*\*\s*1024/);
  assert.match(materialsSrc, /app\.post\('\/api\/shares\/upload'/);
  assert.match(materialsSrc, /rawLength > MAX_SHARE_UPLOAD_BYTES[\s\S]{0,120}HttpException\(413/);
  assert.match(materialsSrc, /totalBytes > MAX_SHARE_UPLOAD_BYTES[\s\S]{0,160}HttpException\(413/);

  const appSrc = readFileSync(
    join(REPO_ROOT, 'skills/autoskill/app/autoskill/server/app.mts'),
    'utf8',
  );
  assert.match(appSrc, /trimmedPath === '\/api\/shares\/upload'/);
  assert.match(
    appSrc,
    /role === 'center' && isCenterLocalOnlyPath\(trimmedPath\)\s*&&\s*!\(LOCAL_HOSTS\.has\(reqHost\)\s*&&\s*LOCAL_HOSTS\.has\(request\.client\?\.host\s*\?\?\s*''\)\)/,
  );
  assert.match(appSrc, /status_code:\s*403/);
});
