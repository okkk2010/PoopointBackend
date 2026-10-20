import { Router } from 'express';
import { adminAuth, adminDto, requirePermission, verifyAdminPassword } from '../lib/admin-auth.js';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import { hashToken, newToken, setSessionCookie, clearSessionCookie, uuid } from '../lib/security.js';
import { parsePage, pageRows } from '../lib/pagination.js';
import { retryableTransaction } from '../lib/db.js';
import { lockLinkScope, endLinks } from '../services/links.js';
import { adminLogDto, runAdminMutation, writeAdminAudit, requireReason, requireVersion } from '../services/admin.js';
import { createAdminDevicesRouter } from './admin-devices.js';
import { reconcileAdminActivity } from '../services/admin-activity.js';

const invalid = () => new ApiError(400, 'INVALID_REQUEST', '조회 조건을 확인해주세요.');
const userMissing = () => new ApiError(404, 'USER_NOT_FOUND', '회원을 찾을 수 없어요.');

function idInput(value) { if (!uuid(value)) throw invalid(); return value.toLowerCase(); }
function queryText(value, max = 100) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > max) throw invalid();
  return value.trim();
}
function dateInput(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 64 || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw invalid();
  return new Date(value);
}

async function userDto(client, row) {
  const [current, withdrawal] = await Promise.all([
    row.status === 'ACTIVE' ? client.query(`SELECT l.id, l.device_id, d.name AS device_name, l.linked_at, l.link_expires_at
      FROM device_link_sessions l JOIN auth_sessions a ON a.id = l.auth_session_id
      JOIN devices d ON d.id = l.device_id JOIN device_occupancies o ON o.active_link_id = l.id
      WHERE l.user_id = $1 AND l.status = 'LINKED' AND l.link_expires_at > clock_timestamp()
      AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp() AND d.status = 'ACTIVE' LIMIT 1`, [row.id]) : Promise.resolve({ rows: [] }),
    row.status === 'WITHDRAWN' ? client.query(`SELECT a.username, l.reason, l.occurred_at FROM admin_audit_logs l
      JOIN admin_accounts a ON a.id = l.admin_id WHERE l.target_type = 'USER' AND l.target_id = $1
      AND l.action = 'USER_WITHDRAWN' ORDER BY l.occurred_at DESC, l.id DESC LIMIT 1`, [row.id]) : Promise.resolve({ rows: [] }),
  ]);
  const link = current.rows[0];
  const audit = withdrawal.rows[0];
  const coverage = { trackedFrom: row.activity_tracking_started_at, hasEarlierGap: row.activity_has_earlier_gap };
  return { id: row.id, nickname: row.nickname, status: row.status, pointBalance: row.point_balance,
    createdAt: row.created_at, updatedAt: row.updated_at, lastLoginAt: row.last_login_at,
    lastDeviceAccessAt: row.last_device_access_at, withdrawnAt: row.withdrawn_at,
    withdrawal: audit ? { adminName: audit.username, reason: audit.reason, occurredAt: audit.occurred_at } : null,
    currentLink: link ? { id: link.id, deviceId: link.device_id, deviceName: link.device_name,
      linkedAt: link.linked_at, expiresAt: link.link_expires_at } : null,
    activityCoverage: { login: coverage, deviceAccess: coverage } };
}

/** Bounded filters share the same seek pagination and log projection everywhere. */
async function accessLogs(pool, query, fixedUserId) {
  const { limit, cursor } = parsePage(query);
  const values = [];
  const conditions = [];
  const add = (sql, value) => { values.push(value); conditions.push(sql.replace('?', `$${values.length}`)); };
  if (fixedUserId || query.userId) add('l.user_id = ?::uuid', idInput(fixedUserId || query.userId));
  if (query.deviceId) add('l.device_id = ?::uuid', idInput(query.deviceId));
  const eventType = queryText(query.eventType, 64);
  if (eventType) add('l.event_type = ?', eventType);
  const result = queryText(query.result, 16);
  if (result && !['SUCCESS', 'FAILURE'].includes(result)) throw invalid();
  if (result) add('l.result = ?', result);
  const from = dateInput(query.from);
  const to = dateInput(query.to);
  if (from && to && from > to) throw invalid();
  if (from) add('l.occurred_at >= ?', from);
  if (to) add('l.occurred_at < ?', to);
  if (cursor) {
    values.push(cursor.createdAt, cursor.id);
    conditions.push(`(l.occurred_at, l.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
  }
  values.push(limit + 1);
  await reconcileAdminActivity(pool, { userId: fixedUserId || query.userId, deviceId: query.deviceId });
  const rows = (await pool.query(`SELECT l.*, l.occurred_at::text AS cursor_created_at, u.nickname, d.name AS device_name,
    s.linked_at, s.released_at, s.end_reason, s.status AS link_status,
    CASE WHEN s.released_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM s.released_at - s.linked_at))::float8 END AS duration_seconds
    FROM member_access_logs l
    LEFT JOIN users u ON u.id = l.user_id LEFT JOIN devices d ON d.id = l.device_id
    LEFT JOIN device_link_sessions s ON s.id = l.link_id
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    ORDER BY l.occurred_at DESC, l.id DESC LIMIT $${values.length}`, values)).rows;
  return pageRows(rows, limit, adminLogDto);
}

export function createAdminRouter({ pool, config }) {
  const router = Router();
  const cookieOptions = { path: '/api/admin', secure: config.cookieSecure };

  router.post('/auth/login', asyncHandler(async (request, response) => {
    const username = request.body?.username;
    const password = request.body?.password;
    if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{3,64}$/.test(username)
      || typeof password !== 'string' || password.length < 1 || password.length > 256) {
      throw new ApiError(401, 'ADMIN_INVALID_CREDENTIALS', '관리자 계정과 비밀번호를 확인해주세요.');
    }
    const candidate = (await pool.query('SELECT * FROM admin_accounts WHERE username = $1', [username])).rows[0];
    // A fixed non-secret dummy hash also runs scrypt when the account does not exist.
    const valid = await verifyAdminPassword(password, candidate?.password_hash || `scrypt:${'0'.repeat(32)}:${'0'.repeat(128)}`);
    if (!candidate?.is_active || !valid) throw new ApiError(401, 'ADMIN_INVALID_CREDENTIALS', '관리자 계정과 비밀번호를 확인해주세요.');
    const token = newToken();
    const admin = await retryableTransaction(pool, async (client) => {
      const row = (await client.query('SELECT * FROM admin_accounts WHERE id = $1 FOR UPDATE', [candidate.id])).rows[0];
      if (!row.is_active || row.password_hash !== candidate.password_hash) throw new ApiError(401, 'ADMIN_INVALID_CREDENTIALS', '관리자 계정과 비밀번호를 확인해주세요.');
      await client.query(`INSERT INTO admin_sessions (admin_id, token_hash, expires_at)
        VALUES ($1, $2, clock_timestamp() + ($3 * interval '1 millisecond'))`, [row.id, hashToken(token), config.adminSessionMs]);
      return adminDto(row);
    });
    setSessionCookie(response, config.adminCookieName, token, { ...cookieOptions, maxAgeMs: config.adminSessionMs });
    json(response, { admin });
  }));

  router.use(adminAuth({ pool, config }));
  router.get('/auth/me', (request, response) => json(response, { admin: request.admin }));
  router.post('/auth/logout', asyncHandler(async (request, response) => {
    await pool.query('UPDATE admin_sessions SET revoked_at = clock_timestamp() WHERE id = $1', [request.adminSessionId]);
    clearSessionCookie(response, config.adminCookieName, cookieOptions);
    response.status(204).end();
  }));

  router.get('/summary', requirePermission('users:read'), asyncHandler(async (request, response) => {
    const [users, devices, connections, recentActivity] = await Promise.all([
      pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
        count(*) FILTER (WHERE status = 'WITHDRAWN')::int AS withdrawn FROM users`),
      pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE registered_at IS NOT NULL)::int AS registered,
        count(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
        count(*) FILTER (WHERE is_map_visible AND status = 'ACTIVE' AND registered_at IS NOT NULL
          AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180)::int AS visible FROM devices`),
      pool.query(`SELECT count(*)::int AS total FROM device_link_sessions l
        JOIN device_occupancies o ON o.active_link_id = l.id JOIN users u ON u.id = l.user_id
        JOIN auth_sessions a ON a.id = l.auth_session_id JOIN devices d ON d.id = l.device_id
        WHERE l.status = 'LINKED' AND l.link_expires_at > clock_timestamp() AND u.status = 'ACTIVE'
        AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp() AND d.status = 'ACTIVE'`),
      accessLogs(pool, { limit: '8' }),
    ]);
    json(response, { users: users.rows[0], devices: devices.rows[0], activeConnections: connections.rows[0].total,
      recentActivity: recentActivity.items });
  }));
  router.get('/access-logs', requirePermission('users:logs:read'), asyncHandler(async (request, response) => {
    json(response, await accessLogs(pool, request.query));
  }));

  router.get('/users', requirePermission('users:read'), asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const values = [];
    const conditions = [];
    const add = (sql, value) => { values.push(value); conditions.push(sql.replaceAll('?', `$${values.length}`)); };
    const q = queryText(request.query.q);
    if (q) {
      values.push(`%${q.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`, q);
      conditions.push(`(nickname ILIKE $${values.length - 1} OR id::text = $${values.length})`);
    }
    const status = queryText(request.query.status, 16);
    if (status && !['ACTIVE', 'WITHDRAWN'].includes(status)) throw invalid();
    if (status) add('status = ?', status);
    const field = request.query.dateField || 'createdAt';
    if (typeof field !== 'string' || !['createdAt', 'lastLoginAt', 'lastDeviceAccessAt'].includes(field)) throw invalid();
    const column = { createdAt: 'created_at', lastLoginAt: 'last_login_at', lastDeviceAccessAt: 'last_device_access_at' }[field];
    if (!column) throw invalid();
    const from = dateInput(request.query.from);
    const to = dateInput(request.query.to);
    if (from && to && from > to) throw invalid();
    if (from) add(`${column} >= ?`, from);
    if (to) add(`${column} < ?`, to);
    if (cursor) {
      values.push(cursor.createdAt, cursor.id);
      conditions.push(`(created_at, id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
    }
    values.push(limit + 1);
    const rows = (await pool.query(`SELECT *, created_at::text AS cursor_created_at FROM users ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values)).rows;
    const page = pageRows(rows, limit);
    page.items = await Promise.all(page.items.map((row) => userDto(pool, row)));
    json(response, page);
  }));

  router.get('/users/:id', requirePermission('users:read'), asyncHandler(async (request, response) => {
    const row = (await pool.query('SELECT * FROM users WHERE id = $1', [idInput(request.params.id)])).rows[0];
    if (!row) throw userMissing();
    json(response, await userDto(pool, row));
  }));
  router.get('/users/:id/access-logs', requirePermission('users:logs:read'), asyncHandler(async (request, response) => {
    const id = idInput(request.params.id);
    if (!(await pool.query('SELECT id FROM users WHERE id = $1', [id])).rowCount) throw userMissing();
    json(response, await accessLogs(pool, request.query, id));
  }));
  router.get('/users/:id/audit-logs', requirePermission('users:logs:read'), asyncHandler(async (request, response) => {
    const id = idInput(request.params.id);
    if (!(await pool.query('SELECT id FROM users WHERE id = $1', [id])).rowCount) throw userMissing();
    const { limit, cursor } = parsePage(request.query);
    const values = [id];
    const seek = cursor ? 'AND (l.occurred_at, l.id) < ($2::timestamptz, $3::uuid)' : '';
    if (cursor) values.push(cursor.createdAt, cursor.id);
    values.push(limit + 1);
    const rows = (await pool.query(`SELECT l.*, a.username AS admin_name, l.occurred_at::text AS cursor_created_at
      FROM admin_audit_logs l JOIN admin_accounts a ON a.id = l.admin_id
      WHERE l.target_type = 'USER' AND l.target_id = $1 ${seek}
      ORDER BY l.occurred_at DESC, l.id DESC LIMIT $${values.length}`, values)).rows;
    json(response, pageRows(rows, limit, adminLogDto));
  }));

  const changeUser = (withdraw) => asyncHandler(async (request, response) => {
    const userId = idInput(request.params.id);
    const allowedFields = withdraw ? ['reason', 'expectedUpdatedAt'] : ['nickname', 'reason', 'expectedUpdatedAt'];
    if (Object.keys(request.body || {}).some((field) => !allowedFields.includes(field))) throw invalid();
    const reason = requireReason(request.body);
    let nickname;
    if (!withdraw) {
      nickname = typeof request.body.nickname === 'string' ? request.body.nickname.normalize('NFKC').trim() : '';
      if (!/^[가-힣A-Za-z0-9_-]{2,12}$/u.test(nickname)) throw new ApiError(400, 'NICKNAME_INVALID', '닉네임은 한글, 영문, 숫자, 밑줄, 하이픈으로 2~12자 입력해주세요.');
    }
    let result;
    try {
      result = await runAdminMutation({ pool, request, operation: withdraw ? 'admin.user.withdraw' : 'admin.user.update' }, async (client) => {
        await lockLinkScope(client, { userIds: [userId] });
        const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
        if (!user) throw userMissing();
        requireVersion(user, request.body.expectedUpdatedAt);
        if (user.status === 'WITHDRAWN') throw new ApiError(409, 'USER_WITHDRAWN', '이미 탈퇴한 회원이에요.');
        if (!withdraw && user.nickname === nickname) throw new ApiError(409, 'NO_CHANGE', '변경할 닉네임을 입력해주세요.');
        await client.query(`SELECT id FROM auth_sessions WHERE user_id = $1 ORDER BY id FOR UPDATE`, [userId]);
        await client.query(`UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE user_id = $1`, [userId]);
        const links = (await client.query(`SELECT * FROM device_link_sessions WHERE user_id = $1 AND status = 'LINKED' ORDER BY id FOR UPDATE`, [userId])).rows;
        await endLinks(client, links, 'RELEASED', withdraw ? 'MEMBER_WITHDRAWN' : 'ADMIN_NICKNAME_CHANGED', request.correlationId);
        const row = withdraw
          ? (await client.query(`UPDATE users SET status = 'WITHDRAWN', withdrawn_at = clock_timestamp(),
            updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond') WHERE id = $1 RETURNING *`, [userId])).rows[0]
          : (await client.query(`UPDATE users SET nickname = $2, nickname_key = lower($2),
            updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond') WHERE id = $1 RETURNING *`, [userId, nickname])).rows[0];
        await writeAdminAudit(client, { adminId: request.admin.id, targetType: 'USER', targetId: userId,
          action: withdraw ? 'USER_WITHDRAWN' : 'USER_UPDATED', reason,
          changes: withdraw ? { status: { before: user.status, after: 'WITHDRAWN' } }
            : { nickname: { before: user.nickname, after: row.nickname } }, correlationId: request.correlationId });
        return { data: await userDto(client, row) };
      });
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'users_nickname_key_key') throw new ApiError(409, 'NICKNAME_TAKEN', '이미 사용 중이거나 탈퇴한 회원의 닉네임이에요.');
      throw error;
    }
    response.status(result.status).json(result.body);
  });
  router.patch('/users/:id', requirePermission('users:update'), changeUser(false));
  router.post('/users/:id/withdrawal', requirePermission('users:withdraw'), changeUser(true));
  router.use(createAdminDevicesRouter({ pool, config }));
  return router;
}
