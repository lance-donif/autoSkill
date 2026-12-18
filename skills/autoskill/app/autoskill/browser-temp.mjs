// Shorten Linux Chromium socket addresses while keeping browser files in the chosen TMPDIR.
import { lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { hexId, shortSha256 } from './files.mjs';

export const SHORT_ROOT = '/tmp';
export const SOCKET = 'org.chromium.Chromium.XXXXXX/SingletonSocket';

export function location(identity) {
  if (process.platform !== 'linux') return null;
  const key = shortSha256(Buffer.from(String(identity), 'utf8'), 24);
  return join(SHORT_ROOT, `as-chrome-${process.getuid()}-${key}`);
}

function isPrivate(folder) {
  const info = lstatSync(folder);
  return info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0;
}

export function release(folder) {
  if (!folder) return;
  try {
    const link = join(folder, 't');
    if (isPrivate(folder) && lstatSync(link).isSymbolicLink()) {
      unlinkSync(link);
      rmdirSync(folder);
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
  }
}

export function prepare(environment, identity = null) {
  const selected = environment?.TMPDIR;
  if (process.platform !== 'linux' || !selected) return null;
  const original = isAbsolute(selected) ? selected : resolve(selected);
  if (Buffer.byteLength(join(original, SOCKET), 'utf8') < 108) return null;
  const folder = location(identity || hexId());
  const link = join(folder, 't');
  let created = false;
  try {
    try {
      mkdirSync(folder, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!isPrivate(folder)) {
        const permErr = new Error(`临时连接目录不属于当前用户或不是私有目录：${folder}`);
        permErr.name = 'PermissionError';
        throw permErr;
      }
    }
    try {
      symlinkSync(original, link, 'dir');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = lstatSync(link);
      if (!info.isSymbolicLink() || readlinkSync(link) !== original) {
        throw new Error(`临时连接与本次 TMPDIR 不匹配：${link}`);
      }
    }
    environment.TMPDIR = link;
    return folder;
  } catch (error) {
    if (created) {
      try { rmdirSync(folder); } catch { /* concurrent command may own the address */ }
    }
    throw new Error(`Linux 浏览器的 TMPDIR 超过 Unix 套接字路径上限，无法创建短连接。请设置较短的可写 TMPDIR。${error.message}`, { cause: error });
  }
}
