import { AsyncLocalStorage } from 'node:async_hooks';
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
