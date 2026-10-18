import { ApiError } from './http.js';
import { uuid } from './security.js';

const invalid = () => new ApiError(400, 'INVALID_REQUEST', '목록 조회 조건을 확인해주세요.');

export function parsePage(query) {
  const rawLimit = query.limit;
  if (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^[1-9]\d?$/.test(rawLimit))) throw invalid();
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (limit > 50) throw invalid();
  let cursor = null;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(query.cursor)) throw invalid();
    try {
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (!cursor || !uuid(cursor.id) || typeof cursor.createdAt !== 'string'
        || cursor.createdAt.length > 64 || !Number.isFinite(Date.parse(cursor.createdAt))) throw invalid();
      if (cursor.sortOrder !== undefined && (!Number.isInteger(cursor.sortOrder)
        || cursor.sortOrder < -2147483648 || cursor.sortOrder > 2147483647)) throw invalid();
    } catch { throw invalid(); }
  }
  return { limit, cursor };
}

export function encodeCursor(row) {
  const createdAt = row.cursor_created_at || row.created_at || row.createdAt;
  return Buffer.from(JSON.stringify({ createdAt: createdAt instanceof Date ? createdAt.toISOString() : createdAt,
    id: row.id, ...(Number.isInteger(row.sort_order) ? { sortOrder: row.sort_order } : {}) })).toString('base64url');
}

export function pageRows(rows, limit, mapper = (row) => row) {
  const items = rows.slice(0, limit);
  return { items: items.map(mapper), nextCursor: rows.length > limit ? encodeCursor(items.at(-1)) : null };
}
