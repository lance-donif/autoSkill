import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './files.mjs';

const sessions = new AsyncLocalStorage();

export function sessionId() {
  const selected = sessions.getStore();
  return selected === undefined ? process.env.AUTOSKILL_SESSION || null : selected;
}

export function withSession(value, callback) {
  if (value !== null && typeof value !== 'string') throw new TypeError('会话标识需要是文字');
  return sessions.run(value || null, callback);
}

export function sessionKey() {
  const value = sessionId();
  return value === null ? 'default' : sha256(value).slice(0, 32);
}

function targetFile(localDir) {
  return join(localDir, 'session-targets', `${sessionKey()}.json`);
}

export function setTargetUrl(localDir, projectId, url) {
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
  let map = {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = raw;
  } catch { /* ignore */ }
  map[projectId] = clean;
  writeFileSync(file, JSON.stringify(map), 'utf8');
}

export function getTargetUrl(localDir, projectId) {
  if (!localDir || !projectId) return null;
  try {
    const raw = JSON.parse(readFileSync(targetFile(localDir), 'utf8'));
    const value = raw && typeof raw === 'object' ? raw[projectId] : null;
    return typeof value === 'string' && value ? value : null;
  } catch {
    return null;
  }
}
