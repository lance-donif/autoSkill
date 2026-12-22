import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveTearBinaryPath } from '@anomaly/tear';
import { tryLock } from '../../skills/autoskill/app/autoskill/native-locks.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import { createApp } from '../../skills/autoskill/app/autoskill/server/app.mts';
import * as metricsCache from '../../skills/autoskill/app/autoskill/server/metrics-cache.mts';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface TestServerRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface RunTearHostOptions {
  runs?: number;
  plantBug?: boolean | string;
  replay?: string | null;
  twice?: boolean;
  fixed?: boolean;
  extraEnv?: Record<string, string>;
}

export async function removeTestWorkspace(root: string): Promise<void> {
  metricsCache.close(root);
  // The dispatcher holds this lock until its last log write. Windows denies deletion while held.
  const lock = join(root, '.local', 'queue-worker.lock');
  if (process.platform === 'win32' && existsSync(lock)) {
    const deadline = performance.now() + 15_000;
    for (;;) {
      const release = tryLock(lock, true);
      if (release) {
        release();
        break;
      }
      if (performance.now() >= deadline) throw new Error(`Queue worker still holds ${lock}`);
      await delay(50);
    }
  }
  rmSync(root, { recursive: true, force: true });
}

export async function withTempWorkspace<T>(callback: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-tear-'));
  const caseSheet = join(dir, 'case-sheet');
  mkdirSync(caseSheet, { recursive: true });
  const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_CASE_SKILL = caseSheet;
  try {
    return await paths.withWorkspace(dir, () => callback(dir));
  } finally {
    if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else {
      process.env.AUTOSKILL_CASE_SKILL = prevSheet;
    }
    await removeTestWorkspace(dir);
  }
}

export async function startTestServer(root: string) {
  const app = createApp();
  const server = createServer((req, res) => {
    paths.withWorkspace(root, () => app.handle(req, res));
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function request(path: string, { method = 'GET', headers = {}, body }: TestServerRequestOptions = {}) {
    const reqHeaders: Record<string, string> = { ...headers };
    let payload: string | Uint8Array | undefined;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    } else if (typeof body === 'string' || body instanceof Uint8Array) {
      payload = body;
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload as RequestInit['body'],
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  async function close(): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    metricsCache.close(root);
  }

  return { app, server, baseUrl, request, close };
}

export function runTearHost(hostFile: string, {
  runs = 40,
  plantBug = false,
  replay = null,
  twice = false,
  fixed = false,
  extraEnv = {},
}: RunTearHostOptions = {}) {
  const tearBin = resolveTearBinaryPath();
  const relHost = relative(REPO_ROOT, resolve(REPO_ROOT, hostFile)).replaceAll('\\', '/');
  const args = ['test', '--host', `node ${relHost}`, '--json'];
  if (replay) {
    args.push('--replay', replay);
  } else {
    args.push('--runs', String(runs));
  }
  if (typeof plantBug === 'string' && plantBug) {
    args.push('--bug-name', plantBug);
  } else if (plantBug === true) {
    args.push('--plant-bug');
  }
  if (twice) args.push('--twice');
  if (fixed) args.push('--fixed');

  const nodeDir = dirname(process.execPath);
  const env = {
    ...process.env,
    PATH: `${nodeDir}${delimiter}${process.env.PATH || ''}`,
    AUTOSKILL_BRIDGE: 'off',
    AUTOSKILL_HEADED: '0',
    ...extraEnv,
  };
  const proc = spawnSync(tearBin, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    // Each MBT trial starts a fresh host. Keep the short replay budget independent of trial count.
    // Give Windows extra headroom for NTFS/SQLite jitter (e.g., 50 runs => 375_000ms).
    timeout: replay || plantBug
      ? 120_000
      : Math.max(180_000, runs * (process.platform === 'win32' ? 7_500 : 6_000)),
    windowsHide: true,
  });
  const stdout = (proc.stdout || '').trim();
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let parsed: unknown = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line) continue;
    try {
      parsed = JSON.parse(line);
      break;
    } catch {
      // Keep scanning backward for the JSON report line.
    }
  }
  return {
    status: proc.status,
    signal: proc.signal,
    stdout,
    stderr: [proc.error?.message, proc.stderr].filter(Boolean).join('\n'),
    report: parsed,
  };
}
