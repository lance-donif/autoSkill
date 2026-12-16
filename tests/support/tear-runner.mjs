import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTearBinaryPath } from '@anomaly/tear';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mjs';
import { createApp } from '../../skills/autoskill/app/autoskill/server/app.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function withTempWorkspace(callback) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-tear-'));
  const caseSheet = join(dir, 'case-sheet');
  mkdirSync(caseSheet, { recursive: true });
  const prevSheet = process.env.AUTOSKILL_CASE_SKILL;
  process.env.AUTOSKILL_CASE_SKILL = caseSheet;
  try {
    return await paths.withWorkspace(dir, () => callback(dir));
  } finally {
    if (prevSheet === undefined) Reflect.deleteProperty(process.env, 'AUTOSKILL_CASE_SKILL');
    else process.env.AUTOSKILL_CASE_SKILL = prevSheet;
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function startTestServer(root) {
  const app = createApp();
  const server = createServer((req, res) => {
    paths.withWorkspace(root, () => app.handle(req, res));
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function request(path, { method = 'GET', headers = {}, body } = {}) {
    const reqHeaders = { ...headers };
    let payload = body;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await fetch(`${baseUrl}${path}`, { method, headers: reqHeaders, body: payload });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }

  return { app, server, baseUrl, request, close };
}

export function runTearHost(hostFile, {
  runs = 40,
  plantBug = false,
  replay = null,
  twice = false,
  fixed = false,
  extraEnv = {},
} = {}) {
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
    timeout: replay || plantBug ? 120_000 : Math.max(180_000, runs * 6_000),
    windowsHide: true,
  });
  const stdout = (proc.stdout || '').trim();
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      parsed = JSON.parse(lines[i]);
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
