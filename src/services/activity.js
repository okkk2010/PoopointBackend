import { randomUUID } from 'node:crypto';
import { ApiError } from '../lib/http.js';

/** Persist only stable identifiers and codes; request payloads and credentials never enter this log. */
export async function recordActivity(client, {
  userId = null, eventType, result = 'SUCCESS', resultCode = 'OK', occurredAt = null,
  deviceId = null, linkId = null, correlationId = randomUUID(),
}) {
  await client.query(`INSERT INTO member_access_logs
    (user_id, event_type, result, result_code, occurred_at, device_id, link_id, correlation_id)
    VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, clock_timestamp()), $6, $7, $8)`,
  [userId, eventType, result, resultCode, occurredAt, deviceId, linkId, correlationId]);
}

/** Failure logging runs after rollback and must not replace the original API error. */
export async function recordFailedActivity(pool, fields, error) {
  try {
    await recordActivity(pool, { ...fields, result: 'FAILURE',
      resultCode: error instanceof ApiError ? error.code : 'OPERATION_FAILED' });
  } catch {
    // Deliberately omit driver messages, query text, request fields and credentials.
    console.error('MEMBER_ACTIVITY_LOG_FAILED');
  }
}
