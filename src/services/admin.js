import { createHash, randomUUID } from 'node:crypto';
import { retryableTransaction } from '../lib/db.js';
import { ApiError } from '../lib/http.js';

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

/** Same-key requests serialize; all effects and their replayable response commit together. */
export async function runAdminMutation({ pool, request, operation }, action) {
  const key = request.get('Idempotency-Key');
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,200}$/.test(key)) {
    throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', '8~200자의 Idempotency-Key 헤더가 필요해요.');
  }
  const digest = createHash('sha256').update(JSON.stringify(stable({ method: request.method, path: request.originalUrl, body: request.body }))).digest('hex');
  request.correlationId = randomUUID();
  return retryableTransaction(pool, async (client) => {
    const session = (await client.query(`SELECT s.id FROM admin_sessions s JOIN admin_accounts a ON a.id = s.admin_id
      WHERE s.id = $1 AND a.id = $2 AND a.is_active AND s.revoked_at IS NULL
      AND s.expires_at > clock_timestamp() AND a.role = $3 FOR SHARE OF s, a`,
    [request.adminSessionId, request.admin.id, request.admin.role])).rows[0];
    if (!session) throw new ApiError(401, 'ADMIN_UNAUTHENTICATED', '관리자로 다시 로그인해주세요.');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`admin:${request.admin.id}:${operation}:${key}`]);
    const existing = (await client.query(`SELECT * FROM admin_idempotency_records
      WHERE admin_id = $1 AND operation = $2 AND key = $3`, [request.admin.id, operation, key])).rows[0];
    if (existing) {
      if (existing.request_hash !== digest) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '같은 요청 키에 다른 내용을 사용할 수 없어요.');
      return { status: existing.response_status, body: existing.response_body };
    }
    const result = await action(client);
    const { status = 200, data } = result;
    const body = { data };
    // One-time credentials may be returned to their issuer without retaining
    // plaintext in the replay table. A replay then reports successful completion.
    const storedBody = { data: Object.hasOwn(result, 'replayData') ? result.replayData : data };
    await client.query(`INSERT INTO admin_idempotency_records (admin_id, operation, key, request_hash, response_status, response_body)
      VALUES ($1, $2, $3, $4, $5, $6)`, [request.admin.id, operation, key, digest, status, storedBody]);
    return { status, body };
  });
}

export async function writeAdminAudit(client, { adminId, targetType, targetId, action, reason, changes = {}, correlationId }) {
  await client.query(`INSERT INTO admin_audit_logs (admin_id, target_type, target_id, action, reason, changes, correlation_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [adminId, targetType, targetId, action, reason, changes, correlationId]);
}

export function requireReason(body) {
  if (typeof body?.reason !== 'string' || body.reason.trim().length < 2 || body.reason.trim().length > 500) {
    throw new ApiError(400, 'REASON_REQUIRED', '작업 사유를 2~500자로 입력해주세요.');
  }
  return body.reason.trim();
}

export function requireVersion(row, expected) {
  if (typeof expected !== 'string' || !Number.isFinite(Date.parse(expected))) {
    throw new ApiError(400, 'VERSION_REQUIRED', '현재 정보의 수정 시각을 함께 보내주세요.');
  }
  if (new Date(row.updated_at).getTime() !== Date.parse(expected)) {
    throw new ApiError(409, 'VERSION_CONFLICT', '다른 관리자가 정보를 수정했어요. 새로고침 후 다시 시도해주세요.');
  }
}

export function adminLogDto(row) {
  if (row.action) return { id: row.id, targetType: row.target_type, targetId: row.target_id, adminId: row.admin_id,
    adminName: row.admin_name, action: row.action, reason: row.reason, changes: row.changes,
    occurredAt: row.occurred_at, correlationId: row.correlation_id };
  return { id: row.id, userId: row.user_id, nickname: row.nickname, eventType: row.event_type, result: row.result,
    resultCode: row.result_code, occurredAt: row.occurred_at, recordedAt: row.recorded_at, deviceId: row.device_id,
    deviceName: row.device_name, linkId: row.link_id, linkedAt: row.linked_at ?? null,
    releasedAt: row.released_at ?? null, endReason: row.end_reason ?? null, status: row.link_status ?? null,
    durationSeconds: row.duration_seconds ?? null, correlationId: row.correlation_id };
}
