import { ApiError, asyncHandler } from './http.js';
import { hashToken, readCookie } from './security.js';

export async function authenticateUser(pool, request, { config }) {
  const token = readCookie(request, config.userCookieName);
  if (!token || token.length > 256) throw new ApiError(401, 'UNAUTHENTICATED', '로그인 후 이용해주세요.');
  const { rows } = await pool.query(`
    SELECT s.id, s.user_id, s.expires_at, u.nickname, u.point_balance
    FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
      AND u.status = 'ACTIVE'
  `, [hashToken(token)]);
  const row = rows[0];
  if (!row) throw new ApiError(401, 'UNAUTHENTICATED', '로그인 후 이용해주세요.');
  return { id: row.id, userId: row.user_id, nickname: row.nickname, pointBalance: row.point_balance, expiresAt: row.expires_at };
}

export const userAuth = ({ pool, config }) => asyncHandler(async (request, response, next) => {
  request.auth = await authenticateUser(pool, request, { config });
  next();
});
