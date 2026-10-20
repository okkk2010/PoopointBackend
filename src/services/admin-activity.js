import { retryableTransaction } from '../lib/db.js';
import { lockLinkScope, reconcileLinks } from './links.js';

const reconciliationBatchSize = 100;

/** Materialize idle expirations before admin log reads, without a background worker.
 * A read handles at most 100 stale connection scopes; subsequent reads drain any backlog.
 * Discovery is unlocked. Existing device-first transition locks recheck the actual state.
 */
export async function reconcileAdminActivity(pool, { userId = null, deviceId = null } = {}) {
  const candidates = (await pool.query(`SELECT l.device_id FROM device_link_sessions l
    JOIN auth_sessions a ON a.id = l.auth_session_id JOIN users u ON u.id = l.user_id
    JOIN devices d ON d.id = l.device_id
    LEFT JOIN device_occupancies o ON o.device_id = l.device_id
    WHERE l.status = 'LINKED' AND ($1::uuid IS NULL OR l.user_id = $1)
      AND ($2::uuid IS NULL OR l.device_id = $2)
      AND (l.link_expires_at <= clock_timestamp() OR a.expires_at <= clock_timestamp()
        OR a.revoked_at IS NOT NULL OR u.status <> 'ACTIVE' OR d.status <> 'ACTIVE'
        OR o.active_link_id IS DISTINCT FROM l.id)
    ORDER BY LEAST(l.link_expires_at, a.expires_at), l.id LIMIT $3`,
  [userId, deviceId, reconciliationBatchSize])).rows;
  if (!candidates.length) return;
  await retryableTransaction(pool, async (client) => {
    const scope = await lockLinkScope(client, { deviceIds: candidates.map((row) => row.device_id) });
    await reconcileLinks(client, scope.deviceIds);
  });
}
