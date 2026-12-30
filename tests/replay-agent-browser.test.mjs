import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const BIN = resolve(process.env.AUTOSKILL_BLOOD_BIN || '/tmp/autoskill-bin/autoskill-blood');

async function createAgentBrowserShim(dir, options = {}) {
  const shimPath = join(dir, 'agent-browser-shim.mjs');
  const logPath = join(dir, 'agent-browser-calls.jsonl');
  const envLogPath = join(dir, 'agent-browser-env.jsonl');
  const failMatch = options.failMatch || '';
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const logFile = ${JSON.stringify(logPath)};
const envLogFile = ${JSON.stringify(envLogPath)};
const failMatch = ${JSON.stringify(failMatch)};
const args = argv[0] === '--session' ? argv.slice(2) : argv;
let stdinData = '';
if (args[0] === 'batch') {
  try { stdinData = readFileSync(0, 'utf8'); } catch {}
}
appendFileSync(logFile, JSON.stringify({ argv, stdin: stdinData }) + '\\n');
appendFileSync(envLogFile, JSON.stringify({
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD || '',
  AGENT_BROWSER_SKIP_DOWNLOAD: process.env.AGENT_BROWSER_SKIP_DOWNLOAD || '',
  PUPPETEER_SKIP_DOWNLOAD: process.env.PUPPETEER_SKIP_DOWNLOAD || '',
  AGENT_BROWSER_SESSION: process.env.AGENT_BROWSER_SESSION || '',
  LEAKED_TEST_SECRET: process.env.SHIM_SECRET_SHOULD_BE_STRIPPED || '',
}) + '\\n');

const cmd = args.join(' ');
if (failMatch && cmd.includes(failMatch) && args[0] !== 'close') {
  process.stderr.write('Error: injected failure on ' + cmd + '\\n');
  process.exit(1);
}

if (args[0] === 'batch') {
  const cmds = JSON.parse(stdinData || '[]');
  const results = cmds.map(c => ({
    command: c,
    error: null,
    result: c[0] === 'get' ? { text: 'Order Saved OK' } : c[0] === 'is' ? { visible: true } : { ok: true },
    success: true,
  }));
  process.stdout.write(JSON.stringify(results) + '\\n');
} else if (args[0] === 'get' && args[1] === 'text') {
  process.stdout.write('Order Saved OK\\n');
} else if (args[0] === 'is' && args[1] === 'visible') {
  process.stdout.write('true\\n');
} else if (args[0] === 'close') {
  process.stdout.write('closed\\n');
} else {
  process.stdout.write('ok\\n');
}
process.exit(0);
`;
  await writeFile(shimPath, script, { encoding: 'utf8', mode: 0o755 });
  await chmod(shimPath, 0o755);
  return { shimPath, logPath, envLogPath };
}

async function runCli(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(BIN, args, { env, timeout: 30000 });
    return { code: 0, stdout, stderr, json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = err.stdout || '';
    const stderr = err.stderr || '';
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    return { code: typeof err.code === 'number' ? err.code : 1, stdout, stderr, json };
  }
}

async function readJsonl(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

function cmdOf(entry) {
  const argv = Array.isArray(entry) ? entry : entry.argv;
  return argv[0] === '--session' ? argv.slice(2) : argv;
}

test('E2 agent-browser replay success path: legacy steps, native commands, iframe batch-stdin reset, offline env, forced close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-ab-pass-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { shimPath, logPath, envLogPath } = await createAgentBrowserShim(dir);
  const env = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dir,
    AUTOSKILL_BROWSER_CLI_BIN: shimPath,
    SHIM_SECRET_SHOULD_BE_STRIPPED: 'must-not-leak',
  };

  assert.equal((await runCli(['project', 'add', 'demo', 'Demo', 'http://127.0.0.1:8080'], env)).code, 0);
  assert.equal((await runCli(['record', 'start', 'rec-pass', 'demo', 'case-pass', 'Login flow'], env)).code, 0);

  const steps = [
    { action: 'goto', by: '', target: '', value: 'http://127.0.0.1:8080/login', label: 'Open login' },
    { action: 'fill', by: 'label', target: 'Email', value: 'qa@example.test', label: 'Fill email' },
    { action: 'click', by: 'role', target: 'button', value: '', label: 'Submit' },
    { action: 'click', by: 'testid', target: 'iframe#app >> save-btn', value: '', label: 'Save in iframe' },
    { action: 'assert_visible', by: 'css', target: '#dashboard', value: '', label: 'Check visible' },
    { action: 'assert_text', by: 'css', target: '#status', value: 'Order Saved OK', label: 'Check text' },
  ];
  const stepsFile = join(dir, 'steps.json');
  await writeFile(stepsFile, JSON.stringify(steps));
  assert.equal((await runCli(['record', 'steps', 'rec-pass', stepsFile], env)).code, 0);
  assert.equal((await runCli(['record', 'stop', 'rec-pass'], env)).code, 0);

  const replayRes = await runCli(['replay', 'demo', 'case-pass', 'run-pass-1'], env);
  assert.equal(replayRes.code, 0, replayRes.stdout + replayRes.stderr);
  assert.equal(replayRes.json?.status, 'passed');
  assert.equal(replayRes.json?.kind, 'ui');
  assert.equal(replayRes.json?.reason, '');

  const entries = await readJsonl(logPath);
  const envLogs = await readJsonl(envLogPath);
  assert.ok(entries.length >= 8, `expected >= 8 shim calls, got ${entries.length}`);

  // Every command must be scoped to --session replay-run-pass-1
  for (const e of entries) {
    assert.equal(e.argv[0], '--session');
    assert.equal(e.argv[1], 'replay-run-pass-1');
  }

  const cmds = entries.map(cmdOf);
  assert.deepEqual(cmds[0], ['open', 'http://127.0.0.1:8080/login']);
  assert.ok(cmds.some(c => c[0] === 'find' && c[1] === 'label' && c[2] === 'Email' && c[3] === 'fill'));
  assert.ok(cmds.some(c => c[0] === 'find' && c[1] === 'role' && c[2] === 'button' && c[3] === 'click'));

  // Frame chain MUST execute in a single batch --bail --json process via stdin
  const batchEntry = entries.find(e => cmdOf(e)[0] === 'batch');
  assert.ok(batchEntry, 'expected frame chain to invoke batch --bail --json');
  const batchCmds = JSON.parse(batchEntry.stdin);
  assert.deepEqual(batchCmds, [
    ['frame', 'iframe#app'],
    ['click', '[data-testid="save-btn"]'],
    ['frame', 'main'],
  ]);

  assert.ok(cmds.some(c => c[0] === 'wait' && c[1] === '#dashboard'));
  assert.ok(cmds.some(c => c[0] === 'is' && c[1] === 'visible' && c[2] === '#dashboard'));
  assert.ok(cmds.some(c => c[0] === 'get' && c[1] === 'text' && c[2] === '#status'));
  assert.ok(!cmds.some(c => c[0] === 'wait' && c[1] === '--text'), 'global wait --text must not be emitted');

  // Guaranteed close on normal exit
  assert.deepEqual(cmds[cmds.length - 1], ['close']);

  // Offline auto-download protection flags enforced and non-whitelisted env stripped
  assert.ok(envLogs.length > 0);
  for (const e of envLogs) {
    assert.equal(e.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, '1');
    assert.equal(e.AGENT_BROWSER_SKIP_DOWNLOAD, '1');
    assert.equal(e.PUPPETEER_SKIP_DOWNLOAD, '1');
    assert.equal(e.AGENT_BROWSER_SESSION, 'replay-run-pass-1');
    assert.equal(e.LEAKED_TEST_SECRET, '');
  }
});

test('E2 agent-browser replay failure path: accurate error code, step count, and forced close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'autoskill-ab-fail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { shimPath, logPath } = await createAgentBrowserShim(dir, { failMatch: 'is visible' });
  const env = {
    ...process.env,
    AUTOSKILL_DATA_DIR: dir,
    AUTOSKILL_BROWSER_CLI_BIN: shimPath,
  };

  assert.equal((await runCli(['project', 'add', 'demo', 'Demo', 'http://127.0.0.1:8080'], env)).code, 0);
  assert.equal((await runCli(['record', 'start', 'rec-fail', 'demo', 'case-fail', 'Assert fail'], env)).code, 0);

  const steps = [
    { action: 'goto', by: '', target: '', value: 'http://127.0.0.1:8080/', label: 'Open home' },
    { action: 'click', by: 'css', target: '#go', value: '', label: 'Click go' },
    { action: 'assert_visible', by: 'css', target: '#never-appears', value: '', label: 'Expect panel' },
  ];
  const stepsFile = join(dir, 'steps.json');
  await writeFile(stepsFile, JSON.stringify(steps));
  assert.equal((await runCli(['record', 'steps', 'rec-fail', stepsFile], env)).code, 0);
  assert.equal((await runCli(['record', 'stop', 'rec-fail'], env)).code, 0);

  const replayRes = await runCli(['replay', 'demo', 'case-fail', 'run-fail-1'], env);
  assert.equal(replayRes.code, 1);
  assert.equal(replayRes.json?.status, 'failed');
  assert.equal(replayRes.json?.kind, 'ui');
  assert.ok(replayRes.json?.reason.includes('assert_visible_failed'), `unexpected reason: ${replayRes.json?.reason}`);
  assert.ok(replayRes.json?.reason.includes('step 3'), `expected step 3 in reason: ${replayRes.json?.reason}`);

  const calls = await readJsonl(logPath);
  const cmds = calls.map(cmdOf);
  assert.ok(cmds.length >= 4);
  // Guaranteed close even when replay fails mid-flow
  assert.deepEqual(cmds[cmds.length - 1], ['close']);
});
