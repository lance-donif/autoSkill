// Native subprocess supervision, durable events and cancellation of the complete process tree.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as runtimeIdentity from '../runtime-identity.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import { isProcessAlive, isWindows } from '../win32.mjs';
import { ProcessJob } from './process-job.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stamp() {
  return new Date().toISOString();
}

export function writeJson(path, value) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${path.split(/[\\/]/).pop()}-${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value), 'utf-8');
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function event(folder, kind, data = {}) {
  const entry = { type: kind, at: stamp(), ...data };
  appendFileSync(join(folder, 'events.jsonl'), `${JSON.stringify(entry)}\n`, 'utf-8');
  return entry;
}

export async function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (isWindows) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // Group may already be gone.
    }
    const deadline = performance.now() + 2000;
    while (child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
      await sleepMs(50);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Ignore if already exited.
      }
    }
  }
  const waitDeadline = performance.now() + 15000;
  while (child.exitCode === null && child.signalCode === null && performance.now() < waitDeadline) {
    await sleepMs(50);
  }
}

async function monitor(child, spec, folder) {
  const start = performance.now();
  let heartbeatAt = 0;
  while (child.exitCode === null && child.signalCode === null) {
    const now = performance.now();
    let cause = '';
    if (existsSync(join(folder, 'cancel'))) {
      cause = 'cancelled';
    } else if (!isProcessAlive(spec.owner_pid) || !runtimeIdentity.owns(spec.owner_pid, spec.owner_identity)) {
      cause = 'owner_exited';
    } else if (spec.timeout && (now - start) / 1000 >= spec.timeout) {
      cause = 'timeout';
    }
    if (cause) {
      await terminate(child);
      return cause;
    }
    if (now - heartbeatAt >= 1000) {
      writeJson(join(folder, 'heartbeat.json'), {
        at: stamp(),
        pid: child.pid,
        owner_identity: runtimeIdentity.current(child.pid),
        elapsed_seconds: (now - start) / 1000,
      });
      heartbeatAt = now;
    }
    await sleepMs(100);
  }
  return 'completed';
}

export async function worker(specFile) {
  const spec = JSON.parse(readFileSync(specFile, 'utf-8'));
  if (!runtimeIdentity.owns(spec.owner_pid, spec.owner_identity)) return;
  const folder = spec.evidence;
  writeJson(join(folder, 'supervisor.json'), {
    pid: process.pid,
    owner_identity: runtimeIdentity.current(),
  });
  let child = null;
  let job = null;
  const started = performance.now();
  let result = { state: 'blocked', exit_code: null };
  let stdoutFd = null;
  let stderrFd = null;

  try {
    job = new ProcessJob();
    let argv = spec.argv;
    if (isWindows) {
      spec.launcher_owner_pid = process.pid;
      spec.launcher_owner_identity = runtimeIdentity.current();
      writeJson(specFile, spec);
      argv = [process.execPath, THIS_FILE, '--windows-launch', specFile];
    }
    stdoutFd = openSync(join(folder, 'stdout.log'), 'w');
    stderrFd = openSync(join(folder, 'stderr.log'), 'w');
    const [cmd, ...args] = argv;
    child = spawn(cmd, args, {
      cwd: spec.cwd,
      env: { ...process.env, ...(spec.env ?? {}) },
      stdio: ['ignore', stdoutFd, stderrFd],
      detached: !isWindows,
      windowsHide: true,
    });
    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', (err) => resolve({ error: err }));
    });
    if (child.pid) {
      job.assign(child.pid);
    }
    if (isWindows) {
      writeFileSync(join(folder, 'launch-ready'), '', 'utf-8');
    }
    event(folder, 'started', { pid: child.pid });
    const state = await monitor(child, spec, folder);
    const exitOutcome = await exitPromise;
    if (exitOutcome.error) throw exitOutcome.error;
    result = { state, exit_code: child.exitCode };
    if (state === 'timeout' || state === 'owner_exited') {
      result.reason = state === 'timeout'
        ? '原生执行超过配置的整体时限'
        : 'autoSkill 运行进程已退出，原生进程树已终止';
      runtimeLog.warn('runner', `process.${state}`, { status: child.exitCode, err: result.reason });
    }
  } catch (error) {
    result.reason = `原生进程无法完成：${error.name || 'Error'}: ${error.message}`;
    runtimeLog.error('runner', 'process.error', { exc: error });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        await terminate(child);
      } catch {
        // Best-effort shutdown.
      }
    }
    if (child && !isWindows && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Ignore if already gone.
      }
    }
    if (stdoutFd !== null) closeSync(stdoutFd);
    if (stderrFd !== null) closeSync(stderrFd);
    if (job) job.close();
    result.duration_ms = Math.round(performance.now() - started);
    writeJson(join(folder, 'process-result.json'), result);
    event(folder, 'finished', result);
  }
}

export class Process {
  constructor(prepared, emit = null) {
    this.folder = prepared.evidence;
    mkdirSync(this.folder, { recursive: true });
    this.emit = emit || (() => { /* noop */ });
    const spec = {
      ...prepared,
      owner_pid: process.pid,
      owner_identity: runtimeIdentity.current(),
    };
    const specFile = join(this.folder, 'process-spec.json');
    writeJson(specFile, spec);
    this.child = spawn(process.execPath, [THIS_FILE, specFile], {
      env: { ...process.env },
      stdio: 'ignore',
      windowsHide: true,
    });
    this._exitPromise = new Promise((resolve) => {
      this.child.once('exit', (code) => resolve(code));
      this.child.once('error', () => resolve(null));
    });
    writeJson(join(this.folder, 'supervisor.json'), {
      pid: this.child.pid,
      owner_identity: runtimeIdentity.current(this.child.pid),
    });
    this.emit({ type: 'supervisor_started', pid: this.child.pid });
  }

  events() {
    const file = join(this.folder, 'events.jsonl');
    if (!existsSync(file)) return [];
    const entries = [];
    for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Skip incomplete line.
      }
    }
    return entries;
  }

  heartbeat() {
    const file = join(this.folder, 'heartbeat.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : {};
  }

  cancel() {
    writeFileSync(join(this.folder, 'cancel'), '', 'utf-8');
  }

  async wait(cancelled = null) {
    let seen = 0;
    while (this.child.exitCode === null && this.child.signalCode === null) {
      if (cancelled?.()) this.cancel();
      const entries = this.events();
      for (const entry of entries.slice(seen)) {
        this.emit(entry);
      }
      seen = entries.length;
      await sleepMs(100);
    }
    await this._exitPromise;
    const entries = this.events();
    for (const entry of entries.slice(seen)) {
      this.emit(entry);
    }
    const resultFile = join(this.folder, 'process-result.json');
    if (!existsSync(resultFile)) {
      return {
        state: 'blocked',
        exit_code: this.child.exitCode,
        reason: '原生进程监督器退出但没有产生回执',
      };
    }
    return JSON.parse(readFileSync(resultFile, 'utf-8'));
  }

  async cleanup() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.cancel();
      const deadline = performance.now() + 30000;
      while (this.child.exitCode === null && this.child.signalCode === null && performance.now() < deadline) {
        await sleepMs(100);
      }
      if (this.child.exitCode === null && this.child.signalCode === null) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
      }
    }
  }
}

export async function windowsLaunch(specFile) {
  const spec = JSON.parse(readFileSync(specFile, 'utf-8'));
  while (true) {
    if (!isProcessAlive(spec.launcher_owner_pid)
      || !runtimeIdentity.owns(spec.launcher_owner_pid, spec.launcher_owner_identity)) {
      return 2;
    }
    if (existsSync(join(spec.evidence, 'launch-ready'))) break;
    await sleepMs(50);
  }
  const [cmd, ...args] = spec.argv;
  const res = spawnSync(cmd, args, {
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  return res.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--windows-launch') {
    const code = await windowsLaunch(process.argv[3]);
    process.exit(code);
  } else if (process.argv[2]) {
    await worker(process.argv[2]);
  }
}

export const write_json = writeJson;
export const windows_launch = windowsLaunch;
