import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { apply } from '../plugin/index.js';

const packageRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const native = join(packageRoot, 'test binary');
const compiler = join(packageRoot, process.platform === 'win32' ? 'blood.exe' : 'blood');

// Exercise apply itself. Only the IO boundaries are substituted, including both
// native and Blood toolchain discovery. No process or network request is made.
test('DSH launch_iff and child ownership across initial probe and disposal', async t => {
  const env = process.env;
  t.after(() => {
    process.env = env;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  process.env = { ...env, PATH: packageRoot, AUTOSKILL_BLOOD_BIN: native };
  let bin, workspace, probe;
  const calls = [], signals = [], probes = [];
  let child;
  t.mock.method(fs, 'existsSync', path =>
    (bin === 'native' && path === native) ||
    (bin === 'compiler' && path === compiler) ||
    path === join(packageRoot, 'workspace.blood'));
  t.mock.method(childProcess, 'spawn', (...args) => {
    calls.push(args);
    return child;
  });
  t.mock.method(http, 'request', (options, respond) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.end = () => {
      probes.push(options);
      // Once a child launches, its next readiness probe always succeeds.
      if (probes.length === 1 && probe !== 'ready') {
        req.emit('error', { code: probe === 'offline' ? 'ECONNREFUSED' : 'ETIMEDOUT' });
        return;
      }
      const res = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
      respond(res);
      res.emit('data', JSON.stringify({ ok: true, store: 'bsqlite', root: workspace || packageRoot, data_id: 1 }));
      res.emit('end');
    };
    return req;
  });
  syncBuiltinESMExports();

  const specialWs = join(tmpdir(), 'autoskill-dsh-model-ws', '数据 dir;$(demo)');
  t.after(() => fs.rmSync(join(tmpdir(), 'autoskill-dsh-model-ws'), { recursive: true, force: true }));
  for (probe of ['ready', 'occupied', 'offline'])
  for (bin of ['missing', 'native', 'compiler'])
  for (const autoStart of [true, false])
  for (const active of [true, false])
  for (workspace of [undefined, specialWs])
  for (const event of ['live', 'exit', 'error']) {
    const label = JSON.stringify({ probe, bin, autoStart, active, workspace, event });
    calls.length = signals.length = probes.length = 0;
    child = new EventEmitter();
    child.exitCode = null;
    child.kill = signal => { signals.push(signal); child.exitCode = 0; };
    let dispose;
    apply({ effect(fn) { dispose = fn(); } }, { autoStart, workspace, port: 9124 });
    try {
      // Cancel before the continuation of the first probe can acquire a child.
      if (!active) dispose();
      await flush();

      const effectiveWorkspace = workspace ?? (env.AUTOSKILL_DATA_DIR ? resolve(env.AUTOSKILL_DATA_DIR) : join(tmpdir(), 'autoskill-blood-data'));
      const launch = active && autoStart && probe === 'offline' && bin !== 'missing';
      assert.equal(calls.length, Number(launch), label);
      assert.equal(probes.length, launch ? 2 : 1, label);
      for (const options of probes) {
        assert.deepEqual(options, { host: '127.0.0.1', port: 9124, path: '/api/data/status', method: 'GET', agent: false }, label);
      }
      if (launch) {
        const [[command, args, options]] = calls;
        const prefix = bin === 'compiler' ? ['run', 'autoskill_bin.main', '--'] : [];
        assert.equal(command, bin === 'compiler' ? compiler : native, label);
        assert.deepEqual(args, [...prefix, 'ui', '9124', '0', effectiveWorkspace], label);
        assert.equal(options.cwd, packageRoot, label);
        assert.ok(!options.shell, label);
        assert.equal(options.env.AUTOSKILL_DATA_DIR, effectiveWorkspace, label);
        if (event !== 'live') child.emit(event, new Error('simulated'));
      }
    } finally {
      dispose?.();
      dispose?.();
    }
    assert.deepEqual(signals, active && autoStart && probe === 'offline' && bin !== 'missing' && event === 'live' ? ['SIGTERM'] : [], label);
  }
});
