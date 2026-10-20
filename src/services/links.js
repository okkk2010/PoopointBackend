import { ApiError } from '../lib/http.js';
import { randomUUID } from 'node:crypto';
import { recordActivity } from './activity.js';

function retryTransaction() {
  const error = new Error('The set of devices changed while acquiring locks.');
  error.code = 'RETRY_TRANSACTION';
  return error;
}

/** All connection transitions lock Device IDs first, then User IDs. */
export async function lockLinkScope(client, { deviceIds = [], userIds = [] } = {}) {
  const requestedUsers = [...new Set(userIds)];
  const discovered = requestedUsers.length
    ? (await client.query(`SELECT device_id FROM device_link_sessions
        WHERE user_id = ANY($1::uuid[]) AND status = 'LINKED'`, [requestedUsers])).rows
    : [];
  const ids = [...new Set([...deviceIds, ...discovered.map((row) => row.device_id)])].sort();
  const devices = ids.length
    ? (await client.query('SELECT * FROM devices WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])).rows
    : [];
  const linkedUsers = ids.length
    ? (await client.query(`SELECT DISTINCT user_id FROM device_link_sessions
        WHERE device_id = ANY($1::uuid[]) AND status = 'LINKED'`, [ids])).rows
    : [];
  const users = [...new Set([...requestedUsers, ...linkedUsers.map((row) => row.user_id)])].sort();
  if (users.length) await client.query('SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [users]);
  if (requestedUsers.length) {
    const current = (await client.query(`SELECT device_id FROM device_link_sessions
      WHERE user_id = ANY($1::uuid[]) AND status = 'LINKED'`, [requestedUsers])).rows;
    if (current.some((row) => !ids.includes(row.device_id))) throw retryTransaction();
  }
  return { deviceIds: ids, devices };
}

export async function endLinks(client, links, status = 'RELEASED', reason = 'USER_RELEASE', correlationId = randomUUID()) {
  if (!links.length) return;
  const ids = links.map((link) => link.id);
  // Callers may provide only IDs. Derive timestamps and identifiers from locked DB rows,
  // and prefer a connection's actual expiration to a later administrative cleanup time.
  const ended = (await client.query(`WITH transition AS MATERIALIZED (SELECT clock_timestamp() AS at), endings AS (
      SELECT l.id, GREATEST(l.linked_at, LEAST(l.link_expires_at, a.expires_at, transition.at)) AS ended_at,
        LEAST(l.link_expires_at, a.expires_at) <= transition.at AS expired,
        CASE WHEN a.expires_at <= l.link_expires_at THEN 'AUTH_EXPIRED' ELSE 'LINK_EXPIRED' END AS expiry_reason
      FROM device_link_sessions l JOIN auth_sessions a ON a.id = l.auth_session_id CROSS JOIN transition
      WHERE l.id = ANY($1::uuid[]) AND l.status = 'LINKED' FOR UPDATE OF l
    ) UPDATE device_link_sessions l SET
      status = CASE WHEN e.expired THEN 'EXPIRED' ELSE $2 END,
      released_at = e.ended_at,
      end_reason = CASE WHEN e.expired THEN e.expiry_reason ELSE $3 END
    FROM endings e WHERE l.id = e.id AND l.status = 'LINKED'
    RETURNING l.*, l.released_at::text AS activity_occurred_at`, [ids, status, reason])).rows;
  // Matching the old link ID prevents a delayed release from removing its successor.
  await client.query('DELETE FROM device_occupancies WHERE active_link_id = ANY($1::uuid[])', [ids]);
  for (const link of ended) {
    await recordActivity(client, { userId: link.user_id, eventType: 'DEVICE_RELEASE',
      resultCode: link.end_reason, occurredAt: link.activity_occurred_at, deviceId: link.device_id, linkId: link.id, correlationId });
  }
}

export async function reconcileLinks(client, deviceIds) {
  if (!deviceIds.length) return [];
  await client.query(`SELECT a.id FROM auth_sessions a
    JOIN device_link_sessions l ON l.auth_session_id = a.id
    WHERE l.device_id = ANY($1::uuid[]) AND l.status = 'LINKED'
    ORDER BY a.id FOR UPDATE OF a`, [deviceIds]);
  const links = (await client.query(`SELECT l.*,
      (l.link_expires_at > clock_timestamp() AND a.expires_at > clock_timestamp()
       AND a.revoked_at IS NULL AND d.status = 'ACTIVE'
       AND u.status = 'ACTIVE' AND o.active_link_id = l.id) AS valid,
      CASE WHEN u.status <> 'ACTIVE' THEN 'MEMBER_WITHDRAWN'
        WHEN d.status <> 'ACTIVE' THEN 'DEVICE_DISABLED'
        WHEN a.revoked_at IS NOT NULL THEN 'AUTH_EXPIRED'
        ELSE 'LINK_EXPIRED' END AS cleanup_reason
    FROM device_link_sessions l JOIN auth_sessions a ON a.id = l.auth_session_id
    JOIN devices d ON d.id = l.device_id
    JOIN users u ON u.id = l.user_id
    LEFT JOIN device_occupancies o ON o.device_id = l.device_id
    WHERE l.device_id = ANY($1::uuid[]) AND l.status = 'LINKED'
    ORDER BY l.id FOR UPDATE OF l`, [deviceIds])).rows;
  if (links.length) await client.query(`SELECT device_id FROM device_occupancies
    WHERE device_id = ANY($1::uuid[]) ORDER BY device_id FOR UPDATE`, [deviceIds]);
  for (const link of links.filter((row) => !row.valid)) {
    await endLinks(client, [link], 'EXPIRED', link.cleanup_reason);
  }
  return links.filter((link) => link.valid);
}

/** Called inside the caller's retryable transaction; only this auth session ends. */
export async function revokeAuthSession(client, sessionId, reason = 'LOGOUT') {
  const session = (await client.query('SELECT user_id FROM auth_sessions WHERE id = $1', [sessionId])).rows[0];
  if (!session) return;
  await lockLinkScope(client, { userIds: [session.user_id] });
  await client.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
  await client.query(`UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp())
    WHERE id = $1`, [sessionId]);
  const links = (await client.query(`SELECT id FROM device_link_sessions
    WHERE auth_session_id = $1 AND status = 'LINKED' ORDER BY id FOR UPDATE`, [sessionId])).rows;
  await endLinks(client, links, 'RELEASED', reason);
}

export async function requireCurrentAuth(client, auth) {
  const session = (await client.query(`SELECT a.id FROM auth_sessions a JOIN users u ON u.id = a.user_id
    WHERE a.id = $1 AND a.user_id = $2 AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp()
      AND u.status = 'ACTIVE'
    FOR UPDATE OF a`, [auth.id, auth.userId])).rows[0];
  if (!session) throw new ApiError(401, 'UNAUTHENTICATED', '로그인이 필요해요.');
}

export async function userLinkDto(client, link) {
  if (!link) return null;
  const device = (await client.query(`SELECT d.id, d.name, d.station_id, s.name AS station_name
    FROM devices d LEFT JOIN stations s ON s.id = d.station_id WHERE d.id = $1`, [link.device_id])).rows[0];
  return {
    id: link.id,
    deviceId: link.device_id,
    device: { id: device.id, name: device.name },
    stationId: device.station_id,
    station: device.station_id ? { id: device.station_id, name: device.station_name } : null,
    userId: link.user_id,
    status: link.status,
    expiresAt: link.link_expires_at,
  };
}
