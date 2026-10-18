import { ApiError } from '../lib/http.js';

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

export async function endLinks(client, links, status = 'RELEASED') {
  if (!links.length) return;
  const ids = links.map((link) => link.id);
  await client.query(`UPDATE device_link_sessions SET status = $2, released_at = clock_timestamp()
    WHERE id = ANY($1::uuid[]) AND status = 'LINKED'`, [ids, status]);
  // Matching the old link ID prevents a delayed release from removing its successor.
  await client.query('DELETE FROM device_occupancies WHERE active_link_id = ANY($1::uuid[])', [ids]);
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
       AND o.active_link_id = l.id) AS valid
    FROM device_link_sessions l JOIN auth_sessions a ON a.id = l.auth_session_id
    JOIN devices d ON d.id = l.device_id
    LEFT JOIN device_occupancies o ON o.device_id = l.device_id
    WHERE l.device_id = ANY($1::uuid[]) AND l.status = 'LINKED'
    ORDER BY l.id FOR UPDATE OF l`, [deviceIds])).rows;
  if (links.length) await client.query(`SELECT device_id FROM device_occupancies
    WHERE device_id = ANY($1::uuid[]) ORDER BY device_id FOR UPDATE`, [deviceIds]);
  await endLinks(client, links.filter((link) => !link.valid), 'EXPIRED');
  return links.filter((link) => link.valid);
}

/** Called inside the caller's retryable transaction; only this auth session ends. */
export async function revokeAuthSession(client, sessionId) {
  const session = (await client.query('SELECT user_id FROM auth_sessions WHERE id = $1', [sessionId])).rows[0];
  if (!session) return;
  await lockLinkScope(client, { userIds: [session.user_id] });
  await client.query('SELECT id FROM auth_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
  await client.query(`UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp())
    WHERE id = $1`, [sessionId]);
  const links = (await client.query(`SELECT id FROM device_link_sessions
    WHERE auth_session_id = $1 AND status = 'LINKED' ORDER BY id FOR UPDATE`, [sessionId])).rows;
  await endLinks(client, links);
}

export async function requireCurrentAuth(client, auth) {
  const session = (await client.query(`SELECT id FROM auth_sessions
    WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()
    FOR UPDATE`, [auth.id, auth.userId])).rows[0];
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
