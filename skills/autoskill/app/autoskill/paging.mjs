import { decodeUtf8Base64 } from './command-input.mjs';
import { isRecord, sha256, stableJson } from './files.mjs';

export class PageError extends Error {
  constructor(message, code = 'validation_error') {
    super(message);
    this.code = code;
    this.details = {};
  }
}

export function revision(value) {
  return sha256(stableJson(value));
}

export function position(cursor, contentRevision, query) {
  if (!cursor) return 0;
  let data;
  try {
    data = JSON.parse(decodeUtf8Base64(cursor));
    if (!isRecord(data) || data.version !== 1 || !Number.isSafeInteger(data.offset) || data.offset < 0) throw new Error('Invalid cursor');
  } catch {
    throw new PageError('分页游标无效；请从第一页重新读取');
  }
  if (data.revision !== contentRevision || data.query !== revision(query)) {
    throw new PageError('内容或查询条件已变化；请从第一页重新读取', 'cursor_expired');
  }
  return data.offset;
}

export function select(items, { contentRevision, query, cursor = null, limit = 50, allItems = false }) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new PageError('每页数量需要是正整数');
  const offset = position(cursor, contentRevision, query);
  if (allItems && cursor) throw new PageError('--all 不能与分页游标同时使用');
  const selected = items.slice(offset, allItems ? undefined : offset + limit);
  const end = offset + selected.length;
  const more = end < items.length;
  const next = more ? Buffer.from(JSON.stringify({ version: 1, revision: contentRevision, query: revision(query), offset: end })).toString('base64url') : null;
  return { selected, page: { total: items.length, returned: selected.length, limit: allItems ? null : limit,
    has_more: more, next_cursor: next, content_revision: contentRevision } };
}
