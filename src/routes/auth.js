import { Router } from 'express';
import { authenticateUser } from '../lib/auth.js';
import { retryableTransaction } from '../lib/db.js';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import {
  clearSessionCookie,
  hashToken,
  newToken,
  readCookie,
  setSessionCookie,
} from '../lib/security.js';
import { lockLinkScope, revokeAuthSession } from '../services/links.js';
import { recordActivity, recordFailedActivity } from '../services/activity.js';

function nicknameInput(body) {
  if (typeof body?.nickname !== 'string') {
    throw new ApiError(400, 'NICKNAME_INVALID', '닉네임을 입력해주세요.');
  }
  const nickname = body.nickname.normalize('NFKC').trim();
  const length = Array.from(nickname).length;
  if (length < 2 || length > 12 || !/^[가-힣A-Za-z0-9_-]+$/u.test(nickname)) {
    throw new ApiError(400, 'NICKNAME_INVALID', '닉네임은 한글, 영문, 숫자, 밑줄, 하이픈으로 2~12자 입력해주세요.');
  }
  return { nickname, key: nickname.toLowerCase() };
}

function authData(user) {
  return { user: { id: user.id, nickname: user.nickname }, pointBalance: user.point_balance };
}

async function revokePresentedSession(client, request, config, reason = 'LOGOUT') {
  const token = readCookie(request, config.userCookieName);
  if (!token) return;
  const { rows } = await client.query('SELECT id FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  if (rows[0]) await revokeAuthSession(client, rows[0].id, reason);
}

export function createAuthRouter({ pool, config }) {
  const router = Router();
  const cookieOptions = { path: '/', secure: config.cookieSecure };

  router.post('/signup', asyncHandler(async (request, response) => {
    const token = newToken();
    let result;
    try {
      const { nickname, key } = nicknameInput(request.body);
      result = await retryableTransaction(pool, async (client) => {
        // Session revocation locks devices before users, matching QR claims.
        await revokePresentedSession(client, request, config, 'SESSION_REPLACED');
        const user = (await client.query(`
          INSERT INTO users (nickname, nickname_key, point_balance, last_login_at)
          VALUES ($1, $2, 5000, clock_timestamp()) RETURNING id, nickname, point_balance, last_login_at::text AS activity_occurred_at
        `, [nickname, key])).rows[0];
        const transaction = (await client.query(`
          INSERT INTO point_transactions (user_id, type, amount, balance_after, description, event_key)
          VALUES ($1, 'SIGNUP_BONUS', 5000, 5000, '가입 축하 포인트', $2) RETURNING id
        `, [user.id, `signup:${user.id}`])).rows[0];
        await client.query(`
          INSERT INTO auth_sessions (user_id, token_hash, expires_at)
          VALUES ($1, $2, $3)
        `, [user.id, hashToken(token), new Date(Date.now() + config.userSessionMs)]);
        await recordActivity(client, { userId: user.id, eventType: 'SIGNUP', occurredAt: user.activity_occurred_at });
        return { ...authData(user), signupBonus: { amount: 5000, transactionId: transaction.id } };
      });
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'users_nickname_key_key') {
        error = new ApiError(409, 'NICKNAME_TAKEN', '이미 사용 중인 닉네임이에요. 로그인해주세요.');
      }
      await recordFailedActivity(pool, { eventType: 'SIGNUP' }, error);
      throw error;
    }
    setSessionCookie(response, config.userCookieName, token, { ...cookieOptions, maxAgeMs: config.userSessionMs });
    json(response, result, 201);
  }));

  router.post('/login', asyncHandler(async (request, response) => {
    const token = newToken();
    let identifiedUserId = null;
    let result;
    try {
      const { key } = nicknameInput(request.body);
      result = await retryableTransaction(pool, async (client) => {
        identifiedUserId = null;
        const target = (await client.query('SELECT id FROM users WHERE nickname_key = $1', [key])).rows[0];
        identifiedUserId = target?.id ?? null;
        if (!target) throw new ApiError(404, 'USER_NOT_FOUND', '아직 가입하지 않은 닉네임이에요. 먼저 가입해주세요.');
        const presentedToken = readCookie(request, config.userCookieName);
        const presented = presentedToken ? (await client.query('SELECT user_id FROM auth_sessions WHERE token_hash = $1', [hashToken(presentedToken)])).rows[0] : null;
        await lockLinkScope(client, { userIds: [target.id, ...(presented ? [presented.user_id] : [])] });
        // An administrator may rename or withdraw the member while this login waits for locks.
        const user = (await client.query(`SELECT id, nickname, point_balance, status
          FROM users WHERE id = $1 AND nickname_key = $2 FOR UPDATE`, [target.id, key])).rows[0];
        if (!user) throw new ApiError(404, 'USER_NOT_FOUND', '아직 가입하지 않은 닉네임이에요. 먼저 가입해주세요.');
        if (user.status !== 'ACTIVE') throw new ApiError(403, 'MEMBER_WITHDRAWN', '탈퇴한 회원이에요.');
        await revokePresentedSession(client, request, config, 'SESSION_REPLACED');
        await client.query(`INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
          [user.id, hashToken(token), new Date(Date.now() + config.userSessionMs)]);
        const activity = (await client.query(`UPDATE users SET last_login_at = clock_timestamp(),
          updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
          WHERE id = $1 RETURNING last_login_at::text AS activity_occurred_at`, [user.id])).rows[0];
        await recordActivity(client, { userId: user.id, eventType: 'LOGIN', occurredAt: activity.activity_occurred_at });
        return authData(user);
      });
    } catch (error) {
      await recordFailedActivity(pool, { userId: identifiedUserId, eventType: 'LOGIN' }, error);
      throw error;
    }
    setSessionCookie(response, config.userCookieName, token, { ...cookieOptions, maxAgeMs: config.userSessionMs });
    json(response, result);
  }));

  router.post('/logout', asyncHandler(async (request, response) => {
    await retryableTransaction(pool, (client) => revokePresentedSession(client, request, config));
    clearSessionCookie(response, config.userCookieName, cookieOptions);
    response.status(204).end();
  }));

  router.get('/me', asyncHandler(async (request, response) => {
    const auth = await authenticateUser(pool, request, { config });
    json(response, { user: { id: auth.userId, nickname: auth.nickname }, pointBalance: auth.pointBalance });
  }));

  return router;
}
