import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWrite, readJsonStrict, sha256 } from './files.mts';
import { withNamedLock } from './locking.mts';

const sessions = new AsyncLocalStorage<string | null>();

export function sessionId(): string | null {
  const selected = sessions.getStore();
  return selected === undefined ? process.env.AUTOSKILL_SESSION || null : selected;
}

export function withSession<T>(value: string | null, callback: () => T): T {
  if (value !== null && typeof value !== 'string') throw new TypeError('会话标识需要是文字');
  return sessions.run(value || null, callback);
}

export function sessionKey(): string {
  const value = sessionId();
  return value === null ? 'default' : sha256(value).slice(0, 32);
}

function targetFile(localDir: string): string {
  return join(localDir, 'session-targets', `${sessionKey()}.json`);
}

export function setTargetUrl(localDir: string, projectId: string, url: unknown): void {
  const clean = String(url || '').trim();
  if (!localDir || !projectId || !/^https?:\/\//i.test(clean)) return;
  try {
    const parsed = new URL(clean);
    if (parsed.pathname === '/' && !parsed.search && !parsed.hash) return;
  } catch {
    return;
  }
  const file = targetFile(localDir);
  mkdirSync(join(localDir, 'session-targets'), { recursive: true });
  const lockRoot = basename(localDir) === '.local' ? dirname(localDir) : localDir;
  withNamedLock('task-context-target', sessionKey(), () => {
    let map: Record<string, unknown> = {};
    try {
      const raw: unknown = readJsonStrict(file);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = raw as Record<string, unknown>;
    } catch { /* ignore */ }
    map[projectId] = clean;
    atomicWrite(file, JSON.stringify(map));
  }, lockRoot);
}

export function getTargetUrl(localDir: string, projectId: string): string | null {
  if (!localDir || !projectId) return null;
  try {
    const raw: unknown = readJsonStrict(targetFile(localDir));
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[projectId] : null;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}
