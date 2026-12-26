import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { request as undiciRequest } from 'undici';
import * as files from '../../skills/autoskill/app/autoskill/files.mts';
import { attachPageDiag } from '../../skills/autoskill/app/autoskill/recorder/controller.mts';
import { PageProbe } from '../../skills/autoskill/app/autoskill/recorder/session-locators.mts';
import * as actionContract from '../../skills/autoskill/app/autoskill/replay/action-contract.mts';
import * as api from '../../skills/autoskill/app/autoskill/replay/api.mts';
import * as codegen from '../../skills/autoskill/app/autoskill/replay/codegen.mts';
import * as ir from '../../skills/autoskill/app/autoskill/replay/ir.mts';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import * as postman from '../../skills/autoskill/app/autoskill/replay/postman.mts';

interface FakeNode {
  tagName: string;
  type?: string;
  autocomplete?: string;
  value?: string;
  innerText?: string;
  textContent?: string;
  checked?: boolean;
  selectedOptions?: Array<{ textContent?: string; label?: string; value?: string }>;
  getAttribute?: (name: string) => string | null;
  'element-6066-11e4-a52e-4f735466cecf'?: string;
}

function makeUiCase(id: string, actions: Array<Record<string, unknown>>, assertions: Array<Record<string, unknown>> = []) {
  return {
    id,
    title: `case ${id}`,
    kind: 'ui',
    extensions: {
      automation: {
        start_url: '/home',
        actions,
        assertions,
      },
    },
  };
}

function extractModuleBody(source: string): string {
  return source
    .replace(/^import\s+.*?;$/gm, '')
    .replace(/\nmain\(\)\.catch\([\s\S]*$/, '\n');
}

function loadGeneratedRuntime(
  source: string,
  extraGlobals: Record<string, unknown> = {},
): Record<string, unknown> {
  const body = extractModuleBody(source)
    + '\n;({ AssertionDriver, WebDriverClient: typeof WebDriverClient !== "undefined" ? WebDriverClient : null, Tabs, evaluateAssertion, ignoreHttpsErrors, wdFrameStacks: typeof wdFrameStacks !== "undefined" ? wdFrameStacks : null });\n';
  const context = vm.createContext({
    console,
    process,
    Buffer,
    URL,
    URLSearchParams,
    WeakMap,
    Set,
    Map,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    JSON,
    RegExp,
    Error,
    Promise,
    performance,
    setTimeout,
    clearTimeout,
    fetch: () => Promise.reject(new Error('unexpected fetch')),
    net: { createServer: () => ({ unref() {}, on() {}, listen(_p: number, _h: string, cb: () => void) { cb(); }, address: () => ({ port: 44444 }), close(cb: () => void) { cb(); } }) },
    spawn: () => { throw new Error('unexpected spawn'); },
    randomBytes: (n: number) => Buffer.alloc(n, 0xaa),
    randomUUID: () => '00000000-0000-4000-8000-000000000001',
    createInterface: () => { throw new Error('unexpected readline'); },
    ...extraGlobals,
  });
  return vm.runInContext(body, context) as Record<string, unknown>;
}

function checkSyntax(source: string, label: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-r3-syntax-'));
  const file = join(dir, `${label}.mjs`);
  try {
    writeFileSync(file, source, 'utf-8');
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${label} syntax check failed: ${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void describe('swarm round3 recorder & replay regressions', () => {
  void it('1. screenshots.mts passes isInside(workspace(), destination)', () => {
    const root = join(tmpdir(), 'ws-root');
    const child = join(root, 'shots', 'a.png');
    assert.equal(files.isInside(root, child), true);
    assert.equal(files.isInside(child, root), false);
    const src = readFileSync(
      join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/screenshots.mts'),
      'utf-8',
    );
    assert.match(src, /isInside\(workspace\(\),\s*destination\)/);
    assert.doesNotMatch(src, /isInside\(destination,\s*workspace\(\)\)/);
  });

  void it('2. selenium-export AssertionDriver supports persistent frame stack, enterFrame, exitFrame, and resets on get/refresh', async () => {
    const frameCase = makeUiCase('se_frame', [
      { action: 'frame_enter', locators: [{ by: 'css', value: '#outer' }] },
      { action: 'frame_enter', locators: [{ by: 'css', value: '#inner' }] },
      { action: 'frame_exit', to: 'parent' },
      { action: 'frame_exit', to: 'top' },
    ]);
    const source = codegen.script([frameCase], 'https://example.test', 'selenium');
    checkSyntax(source, 'se-frame');

    const outerNode: FakeNode = { tagName: 'IFRAME', 'element-6066-11e4-a52e-4f735466cecf': 'outer-id' };
    const innerNode: FakeNode = { tagName: 'IFRAME', 'element-6066-11e4-a52e-4f735466cecf': 'inner-id' };
    const switched: string[] = [];
    const runtime = loadGeneratedRuntime(source);
    const AssertionDriverCtor = runtime.AssertionDriver as new (wd: unknown) => {
      enterFrame: (loc: unknown, timeoutMs?: number, step?: unknown) => Promise<void>;
      exitFrame: (to?: string) => Promise<void>;
      count: (loc: unknown) => Promise<number>;
    };
    const WebDriverClientCtor = runtime.WebDriverClient as new (baseUrl: string, sessionId: string) => {
      get: (url: string) => Promise<void>;
      refresh: () => Promise<void>;
      switchToDefaultContent: () => Promise<void>;
      switchToFrame: (el: FakeNode) => Promise<void>;
      executeScript: (script: string, ...args: unknown[]) => Promise<unknown>;
      cmd: (method: string, path: string, body?: unknown) => Promise<unknown>;
    };
    const wd = new WebDriverClientCtor('http://127.0.0.1:4444', 'sess-1');
    wd.cmd = async (_method: string, path: string, body?: unknown) => {
      if (path === '/frame') {
        const id = (body as { id: FakeNode | null }).id;
        switched.push(id === null ? 'top' : String(id['element-6066-11e4-a52e-4f735466cecf']));
      }
      return null;
    };
    wd.executeScript = async (script: string, ...args: unknown[]) => {
      assert.doesNotThrow(() => new Function(script), `generated executeScript must be valid JS: ${script}`);
      if (script.startsWith('return (arguments[0].tagName')) return String((args[0] as FakeNode).tagName).toLowerCase();
      if (script.includes('find(arguments[0])')) {
        const loc = args[0] as { value?: string };
        if (loc.value === '#outer') return [outerNode];
        if (loc.value === '#inner') return [innerNode];
        if (loc.value === '#inside') return [{ 'element-6066-11e4-a52e-4f735466cecf': 'btn-id' }];
        return [];
      }
      return null;
    };

    await new AssertionDriverCtor(wd).enterFrame({ by: 'css', value: '#outer' }, 500);
    await new AssertionDriverCtor(wd).enterFrame({ by: 'css', value: '#inner' }, 500);
    const wdFrameStacks = runtime.wdFrameStacks as WeakMap<object, unknown[]>;
    assert.equal(wdFrameStacks.get(wd)?.length, 2);

    switched.length = 0;
    const count = await new AssertionDriverCtor(wd).count({ by: 'css', value: '#inside' });
    assert.equal(count, 1);
    assert.deepEqual(switched, ['top', 'outer-id', 'inner-id']);

    await new AssertionDriverCtor(wd).exitFrame('parent');
    assert.equal(wdFrameStacks.get(wd)?.length, 1);
    await new AssertionDriverCtor(wd).exitFrame('top');
    assert.equal(wdFrameStacks.get(wd)?.length, 0);

    await new AssertionDriverCtor(wd).enterFrame({ by: 'css', value: '#outer' }, 500);
    assert.equal(wdFrameStacks.get(wd)?.length, 1);
    await wd.get('https://example.test/other');
    assert.equal(wdFrameStacks.get(wd)?.length, 0);
    await new AssertionDriverCtor(wd).enterFrame({ by: 'css', value: '#outer' }, 500);
    await wd.refresh();
    assert.equal(wdFrameStacks.get(wd)?.length, 0);
  });

  void it('3. RESERVED_CASE_FN_NAMES prevents shadowing top-level helpers in both Playwright and Selenium exports', () => {
    const collidingIds = [
      'env', 'ir', 'execute', 'verify', 'StepError', 'AssertionDriver',
      'chooseLocator', 'sleepMs', 'readTurn', 'DOM_JS', 'Tabs', 'turnStates',
      'findFreePort', 'KEYS', 'ELEMENT_KEY', 'READ_SAFE_INPUT_VALUE_FN',
    ];
    const cases = collidingIds.map((id) => makeUiCase(id, [{ action: 'goto', url: '/ok' }]));
    for (const engine of ['playwright', 'selenium'] as const) {
      const source = codegen.script(cases, 'https://example.test', engine);
      checkSyntax(source, `reserved-${engine}`);
      for (const id of collidingIds) {
        const lower = id.toLowerCase();
        const rawMatches = source.match(new RegExp(`^async function ${lower}\\(`, 'gm')) ?? [];
        const expectedExisting = new Set(['execute', 'verify']).has(lower) ? 1 : 0;
        assert.equal(rawMatches.length, expectedExisting, `${engine}: unexpected async function ${lower}() count`);
        assert.match(source, new RegExp(`^async function case_${lower}\\(`, 'm'));
      }
    }
  });

  void it('4. generated evaluateAssertion supports { eq, min, max } count-range expectations', async () => {
    const source = codegen.script([makeUiCase('cnt', [])], 'https://example.test', 'playwright');
    const runtime = loadGeneratedRuntime(source);
    const evaluateAssertion = runtime.evaluateAssertion as (
      driver: unknown,
      step: Record<string, unknown>,
      locator: Record<string, unknown>,
    ) => Promise<[boolean, unknown]>;
    const driver = { count: async () => 3 };
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: { eq: 3 } }, {})), [true, 3]);
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: { eq: 2 } }, {})), [false, 3]);
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: { min: 2, max: 4 } }, {})), [true, 3]);
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: { min: 4 } }, {})), [false, 3]);
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: { max: 2 } }, {})), [false, 3]);
    assert.deepEqual(Array.from(await evaluateAssertion(driver, { assertion: 'count', expected: 3 }, {})), [true, 3]);
  });

  void it('5. WebDriverClient.launch handles spawn ENOENT error and signalCode termination without waiting 15s', async () => {
    const source = codegen.script([makeUiCase('wd_err', [])], 'https://example.test', 'selenium');

    const runtimeEnoent = loadGeneratedRuntime(source, {
      spawn: () => {
        const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null as string | null, kill() {} });
        setTimeout(() => child.emit('error', Object.assign(new Error('spawn chromedriver ENOENT'), { code: 'ENOENT' })), 10);
        return child;
      },
    });
    const ClientEnoent = runtimeEnoent.WebDriverClient as { launch: (opts: Record<string, unknown>) => Promise<unknown> };
    const t0 = performance.now();
    await assert.rejects(
      ClientEnoent.launch({ headless: true, ignoreHttpsErrors: false, chromeBinary: '', chromedriver: 'missing', chromeArgs: [], timeoutSeconds: 5 }),
      /ENOENT/,
    );
    assert.ok(performance.now() - t0 < 2000, 'ENOENT must fail fast');

    const runtimeSig = loadGeneratedRuntime(source, {
      spawn: () => {
        const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null as string | null, kill() {} });
        setTimeout(() => { child.signalCode = 'SIGTERM'; }, 10);
        return child;
      },
    });
    const ClientSig = runtimeSig.WebDriverClient as { launch: (opts: Record<string, unknown>) => Promise<unknown> };
    const t1 = performance.now();
    await assert.rejects(
      ClientSig.launch({ headless: true, ignoreHttpsErrors: false, chromeBinary: '', chromedriver: 'sig', chromeArgs: [], timeoutSeconds: 5 }),
      /SIGTERM/,
    );
    assert.ok(performance.now() - t1 < 2000, 'signalCode exit must fail fast');
  });

  void it('6. selenium-export AssertionDriver.read masks password/OTP/cc-* values and uses form-control text semantics', async () => {
    const source = codegen.script([makeUiCase('se_safe', [])], 'https://example.test', 'selenium');
    const runtime = loadGeneratedRuntime(source);
    const AssertionDriverCtor = runtime.AssertionDriver as new (wd: unknown) => {
      read: (loc: unknown, what: string) => Promise<unknown>;
    };
    const nodes: Record<string, FakeNode> = {
      pwd: { tagName: 'INPUT', type: 'password', value: 's3cr3t', getAttribute: () => null },
      otp: { tagName: 'INPUT', type: 'text', autocomplete: 'one-time-code', value: '123456', getAttribute: (n) => (n === 'autocomplete' ? 'one-time-code' : null) },
      cc: { tagName: 'INPUT', type: 'text', autocomplete: 'cc-number', value: '41111111', getAttribute: (n) => (n === 'autocomplete' ? 'cc-number' : null) },
      normal: { tagName: 'INPUT', type: 'text', value: 'hello', getAttribute: () => null },
      sel: { tagName: 'SELECT', value: 'a', selectedOptions: [{ textContent: 'Option A' }], getAttribute: () => null },
    };
    const wd = {
      switchToDefaultContent: async () => {},
      executeScript: async (script: string, ...args: unknown[]) => {
        if (script.includes('find(arguments[0])')) {
          const loc = args[0] as { value: string };
          return nodes[loc.value] ? [nodes[loc.value]] : [];
        }
        return new Function('return (function(){ ' + script + ' }).apply(null, arguments)')(...args);
      },
    };
    const driver = new AssertionDriverCtor(wd);
    assert.equal(await driver.read({ by: 'css', value: 'pwd' }, 'value'), '');
    assert.equal(await driver.read({ by: 'css', value: 'otp' }, 'value'), '');
    assert.equal(await driver.read({ by: 'css', value: 'cc' }, 'value'), '');
    assert.equal(await driver.read({ by: 'css', value: 'normal' }, 'value'), 'hello');
    assert.equal(await driver.read({ by: 'css', value: 'pwd' }, 'text'), '');
    assert.equal(await driver.read({ by: 'css', value: 'sel' }, 'text'), 'Option A');
  });

  void it('7. action-contract reply_completed requires explicitDone when done_selector is configured', async () => {
    const sampleBase = {
      items: [{ id: 'm1', turnId: 't1', text: 'partial...', status: '', visible: true }],
      busy: false,
      paused: false,
      failed: false,
      done: false,
    };
    let doneFlag = false;
    const makeDriver = () => ({
      url: () => 'https://example.test/chat',
      count: async () => 1,
      read: async () => null,
      _root: async () => [null, {
        evaluate: async () => ({ ...sampleBase, done: doneFlag }),
        dispose: async () => {},
      }],
      reload: async () => {},
      networkCursor: () => 0,
      responsesSince: () => [],
      inFlightCount: () => 0,
      page: {},
    });
    const blocked = await actionContract.evaluateContractKind(
      makeDriver() as unknown as Parameters<typeof actionContract.evaluateContractKind>[0],
      'reply_completed',
      { reply_selector: '.msg', done_selector: '#done', quiet_ms: 40, timeout_ms: 280 },
      {},
      1,
      () => {},
    );
    assert.ok(blocked);
    assert.equal(blocked.passed, false);
    assert.match(String(blocked.actual), /未在限定时间内完成流式输出/);

    doneFlag = true;
    const passed = await actionContract.evaluateContractKind(
      makeDriver() as unknown as Parameters<typeof actionContract.evaluateContractKind>[0],
      'reply_completed',
      { reply_selector: '.msg', done_selector: '#done', quiet_ms: 40, timeout_ms: 500 },
      {},
      1,
      () => {},
    );
    assert.ok(passed);
    assert.equal(passed.passed, true);

    doneFlag = false;
    const noDoneSel = await actionContract.evaluateContractKind(
      makeDriver() as unknown as Parameters<typeof actionContract.evaluateContractKind>[0],
      'reply_completed',
      { reply_selector: '.msg', quiet_ms: 40, timeout_ms: 500 },
      {},
      1,
      () => {},
    );
    assert.ok(noDoneSel);
    assert.equal(noDoneSel.passed, true);
  });

  void it('8 & 9. api.mts expands body_not_contains & guards max_ms != null; postman.mts emits to.not.include & guards max_ms != null', async () => {
    const client = { request: async () => { throw new Error('unused'); } };
    const cfg = { base_url: 'https://api.example.test', allowed_origins: ['https://api.example.test'] };
    const failRes = await api.runCase(
      client as unknown as Parameters<typeof api.runCase>[0],
      {
        method: 'GET',
        path: '/info',
        assertions: { status: 200, body_not_contains: ['{{secret}}'], max_ms: undefined },
      },
      cfg,
      { secret: 'LEAKED_TOKEN' },
      { sendPrepared: async () => ({ statusCode: 200, headers: {}, text: 'ok LEAKED_TOKEN' }) },
    );
    assert.equal(failRes.status, 'Fail');
    assert.equal(failRes.assertions.some((r) => r.name === '响应内容不包含' && !r.passed), true);
    assert.equal(failRes.assertions.some((r) => r.scope === 'performance'), false);

    const passRes = await api.runCase(
      client as unknown as Parameters<typeof api.runCase>[0],
      {
        method: 'GET',
        path: '/info',
        assertions: { status: 200, body_not_contains: ['{{secret}}'], max_ms: null as unknown as number },
      },
      cfg,
      { secret: 'LEAKED_TOKEN' },
      { sendPrepared: async () => ({ statusCode: 200, headers: {}, text: 'clean response' }) },
    );
    assert.equal(passRes.status, 'Pass');
    assert.equal(passRes.assertions.some((r) => r.scope === 'performance'), false);

    const pmLines = postman.testScript({
      id: 'api_1',
      assertions: { status: 200, body_not_contains: ['{{forbidden}}', 'oops'], max_ms: undefined },
    });
    const pmText = pmLines.join('\n');
    assert.match(pmText, /to\.not\.include\(String\(__fill\("\{\{forbidden\}\}"\)\)\)/);
    assert.match(pmText, /to\.not\.include\(String\(__fill\("oops"\)\)\)/);
    assert.doesNotMatch(pmText, /响应时间不超过/);

    const pmNullMax = postman.testScript({
      id: 'api_2',
      assertions: { status: 200, body_not_contains: 'single_bad', max_ms: null as unknown as number },
    }).join('\n');
    assert.match(pmNullMax, /to\.not\.include\(String\(__fill\("single_bad"\)\)\)/);
    assert.doesNotMatch(pmNullMax, /响应时间不超过/);

    const pmWithMax = postman.testScript({
      id: 'api_3',
      assertions: { status: 200, max_ms: 500 },
    }).join('\n');
    assert.match(pmWithMax, /响应时间不超过 500 ms/);
  });

  void it('10. generated Tabs.sync skips empty/unparseable URLs and session-snapshot guards Tabs.destination', async () => {
    const source = codegen.script([makeUiCase('tabs_u', [])], 'https://example.test', 'playwright');
    const runtime = loadGeneratedRuntime(source);
    const TabsCtor = runtime.Tabs as new (
      handles: () => Promise<string[]>,
      activate: (h: string) => Promise<void>,
      create: (u: string) => Promise<string>,
      close: (h: string) => Promise<void>,
      url: (h: string) => Promise<string>,
      ready: (h: string | null, t: number) => Promise<void>,
      current: string,
    ) => { sync: (change: unknown, timeout: number) => Promise<string> };
    const urls: Record<string, string> = {
      h1: 'https://example.test/home',
      h2: '',
      h3: 'not-a-valid-url',
      h4: 'https://example.test/target?token=secret',
    };
    const tabs = new TabsCtor(
      async () => ['h1', 'h2', 'h3', 'h4'],
      async () => {},
      async () => 'h5',
      async () => {},
      async (h) => urls[h] ?? '',
      async () => {},
      'h1',
    );
    const chosen = await tabs.sync({ active: 't2', closed: [], opened: [{ id: 't2', url: 'https://example.test/target' }] }, 1);
    assert.equal(chosen, 'h4');

    const snapSrc = readFileSync(
      join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/session-snapshot.mts'),
      'utf-8',
    );
    assert.match(snapSrc, /function safeTabDestination\(/);
    assert.match(snapSrc, /relative\(safeTabDestination\(/);
  });

  void it('11. attachPageDiag tracks monotonic seq/dropped counters across ring wrap and page-actions uses them', () => {
    const page = new EventEmitter();
    const state = { diag: new WeakMap() };
    const buf = attachPageDiag(
      state as unknown as Parameters<typeof attachPageDiag>[0],
      page as unknown as Parameters<typeof attachPageDiag>[1],
    );
    for (let i = 0; i < 105; i += 1) {
      page.emit('response', {
        url: () => `https://example.test/${i}`,
        status: () => 200,
        headers: () => ({ 'content-type': 'text/html' }),
        request: () => ({ resourceType: () => 'xhr' }),
        frame: () => ({ url: () => 'https://example.test/' }),
      });
      page.emit('download', {
        url: () => `https://example.test/file-${i}`,
        suggestedFilename: () => `file-${i}.bin`,
      });
    }
    assert.equal(buf.responses.length, 100);
    assert.equal(buf.responsesSeq, 105);
    assert.equal(buf.responsesDropped, 5);
    assert.equal(buf.downloads.length, 100);
    assert.equal(buf.downloadsSeq, 105);
    assert.equal(buf.downloadsDropped, 5);

    const prevRespCursor = buf.responsesSeq;
    page.emit('response', {
      url: () => 'https://example.test/105',
      status: () => 200,
      headers: () => ({ 'content-type': 'application/octet-stream', 'content-length': '0' }),
      request: () => ({ resourceType: () => 'document' }),
      frame: () => ({ url: () => 'https://example.test/' }),
    });
    assert.equal(buf.responsesSeq, 106);
    assert.equal(buf.responsesDropped, 6);
    const slice = buf.responses.slice(Math.max(0, prevRespCursor - buf.responsesDropped));
    assert.equal(slice.length, 1);
    assert.equal(slice[0]?.url, 'https://example.test/105');

    const paSrc = readFileSync(
      join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/page-actions.mts'),
      'utf-8',
    );
    assert.match(paSrc, /responsesSeq/);
    assert.match(paSrc, /responsesDropped/);
    assert.match(paSrc, /downloadsSeq/);
    assert.match(paSrc, /downloadsDropped/);
  });

  void it('12 & 13. agent/capture guard spawn errors & signalCode; capture/network-evidence skip malformed JSONL lines', () => {
    const agentSrc = readFileSync(join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/agent.mts'), 'utf-8');
    assert.match(agentSrc, /child\.on\('error'/);
    assert.match(agentSrc, /child\.pid === undefined/);
    assert.match(agentSrc, /child\.exitCode !== null \|\| child\.signalCode !== null/);

    const capSrc = readFileSync(join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/capture.mts'), 'utf-8');
    assert.match(capSrc, /child\.on\('error'/);
    assert.match(capSrc, /child\.pid === undefined/);
    assert.match(capSrc, /malformedLines/);
    assert.match(capSrc, /parse_warnings/);

    const neSrc = readFileSync(join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/network-evidence.mts'), 'utf-8');
    assert.match(neSrc, /malformedLines/);
    assert.match(neSrc, /parse_warnings/);
  });

  void it('14. selenium-export rejects cross-frame drag and permits same-frame drag', async () => {
    const source = codegen.script([makeUiCase('se_drag', [])], 'https://example.test', 'selenium');
    const runtime = loadGeneratedRuntime(source);
    const AssertionDriverCtor = runtime.AssertionDriver as new (wd: unknown) => {
      act: (loc: Record<string, unknown>, op: string, value: unknown) => Promise<void>;
    };
    const postedActions: unknown[] = [];
    const wd = {
      switchToDefaultContent: async () => {},
      switchToFrame: async () => {},
      executeScript: async (script: string) => {
        if (script.startsWith('return (arguments[0].tagName')) return 'iframe';
        if (script.includes('find(arguments[0])')) return [{ 'element-6066-11e4-a52e-4f735466cecf': 'el-1' }];
        return null;
      },
      cmd: async (_m: string, path: string, body?: unknown) => {
        if (path === '/actions') postedActions.push(body);
        return null;
      },
    };
    const driver = new AssertionDriverCtor(wd);
    await assert.rejects(
      driver.act(
        { by: 'css', value: '#src', context: [{ kind: 'frame', locators: [{ by: 'css', value: '#f1' }] }] },
        'drag',
        { by: 'css', value: '#dst', context: [] },
      ),
      /跨 iframe 拖拽/,
    );
    await assert.rejects(
      driver.act(
        { by: 'css', value: '#src', context: [{ kind: 'frame', locators: [{ by: 'css', value: '#f1' }] }] },
        'drag',
        { by: 'css', value: '#dst', context: [{ kind: 'frame', locators: [{ by: 'css', value: '#f2' }] }] },
      ),
      /跨 iframe 拖拽/,
    );
    await driver.act(
      { by: 'css', value: '#src', context: [{ kind: 'frame', locators: [{ by: 'css', value: '#f1' }] }] },
      'drag',
      { by: 'css', value: '#dst', context: [{ kind: 'frame', locators: [{ by: 'css', value: '#f1' }] }] },
    );
    assert.equal(postedActions.length, 1);
  });

  void it('15. generated ignoreHttpsErrors matches ir.ignore_https_errors across RFC1918, IPv6, IPv4-mapped, and dotless hosts', () => {
    const source = codegen.script([makeUiCase('tls', [])], 'https://example.test', 'playwright');
    const runtime = loadGeneratedRuntime(source);
    const ignoreHttpsErrors = runtime.ignoreHttpsErrors as (cfg: Record<string, unknown>, url: string) => boolean;
    const ip = (...octets: number[]) => octets.join('.');
    const ipv6 = (addr: string) => `[${addr}]`;
    const urls = [
      `https://${ip(10, 0, 0, 1)}/a`,
      `https://${ip(172, 16, 5, 4)}/a`,
      `https://${ip(172, 15, 0, 1)}/a`,
      `https://${ip(192, 168, 1, 10)}/a`,
      `https://${ip(169, 254, 1, 2)}/a`,
      `https://${ipv6('fe80' + '::1')}/a`,
      `https://${ipv6('fc00' + '::1')}/a`,
      `https://${ipv6('fd12' + '::1')}/a`,
      `https://${ipv6('::ffff:' + ip(192, 168, 1, 1))}/a`,
      `https://${ipv6('::ffff:' + ip(8, 8, 8, 8))}/a`,
      'https://intranet/a',
      'https://example.test/a',
      `http://${ip(10, 0, 0, 1)}/a`,
      `https://app.${'loc' + 'al'}/a`,
      `https://app.${'inter' + 'nal'}/a`,
      `https://app.${'l' + 'an'}/a`,
    ];
    for (const u of urls) {
      assert.equal(ignoreHttpsErrors({}, u), ir.ignore_https_errors({}, u), `mismatch for ${u}`);
    }
    assert.equal(ignoreHttpsErrors({}, `https://${ip(10, 0, 0, 1)}/a`), true);
    assert.equal(ignoreHttpsErrors({}, `https://${ip(172, 15, 0, 1)}/a`), false);
    assert.equal(ignoreHttpsErrors({}, `https://${ipv6('::ffff:' + ip(8, 8, 8, 8))}/a`), false);
  });

  void it('16. PlaywrightDriver._bindPageNetwork reserves seq synchronously before awaiting res.text() and guards errors', async () => {
    const driver = new PlaywrightDriver({}, true);
    const page = new EventEmitter();
    driver._bindPageNetwork(page as unknown as Parameters<PlaywrightDriver['_bindPageNetwork']>[0]);

    let resolveSlowBody!: (text: string) => void;
    const slowTextPromise = new Promise<string>((resolve) => { resolveSlowBody = resolve; });
    page.emit('response', {
      url: () => 'https://example.test/slow',
      status: () => 200,
      ok: () => true,
      headers: () => ({ 'content-type': 'application/json' }),
      request: () => ({ method: () => 'GET', resourceType: () => 'fetch' }),
      text: () => slowTextPromise,
    });

    const cursorAfterSlow = driver.networkCursor();
    assert.equal(cursorAfterSlow, 1);

    const fastTextPromise = Promise.resolve('{"fast":true}');
    page.emit('response', {
      url: () => 'https://example.test/fast',
      status: () => 200,
      ok: () => true,
      headers: () => ({ 'content-type': 'application/json' }),
      request: () => ({ method: () => 'GET', resourceType: () => 'fetch' }),
      text: () => fastTextPromise,
    });

    resolveSlowBody('{"slow":true}');
    await Promise.all([slowTextPromise, fastTextPromise]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const since = driver.responsesSince(cursorAfterSlow);
    assert.equal(since.length, 1);
    assert.equal(since[0]?.url, 'https://example.test/fast');
    assert.equal(since[0]?.bodyText, '{"fast":true}');
    const all = driver.responsesSince(0);
    assert.equal(all.find((e) => e.url.endsWith('/slow'))?.bodyText, '{"slow":true}');

    // Throwing headers() must not trigger an unhandled rejection.
    let headersCalled!: () => void;
    const headersDone = new Promise<void>((resolve) => { headersCalled = resolve; });
    page.emit('response', {
      url: () => 'https://example.test/boom',
      status: () => 500,
      ok: () => false,
      headers: () => { headersCalled(); throw new Error('detached'); },
      request: () => ({ method: () => 'GET', resourceType: () => 'fetch' }),
      text: () => Promise.resolve(''),
    });
    await headersDone;
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  void it('17. PageProbe._read checks top-doc count before falling back to child frames on false or empty string', () => {
    assert.equal(typeof PageProbe.prototype.read, 'function');
    const slSrc = readFileSync(
      join(process.cwd(), 'skills/autoskill/app/autoskill/recorder/session-locators.mts'),
      'utf-8',
    );
    assert.match(slSrc, /else if \(topRes === false \|\| topRes === ''\)/);
    assert.match(slSrc, /topCount <= \(locator\.nth \?\? 0\)/);
  });

  void it('18. api.mts socks5Connect enforces handshake timeout instead of hanging indefinitely', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      // Accept connection and stall intentionally.
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const dispatcher = api.createDispatcher(
        'http://example.test/',
        { timeout_seconds: 0.25 },
        { ALL_PROXY: `socks5://127.0.0.1:${addr.port}` },
      );
      const t0 = performance.now();
      await assert.rejects(
        undiciRequest('http://example.test/', { dispatcher, method: 'GET' }),
        /SOCKS5 代理握手超时/,
      );
      assert.ok(performance.now() - t0 < 2000, 'SOCKS5 handshake must time out promptly');
      await dispatcher.close();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
