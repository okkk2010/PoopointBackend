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
import { revokeAuthSession } from '../services/links.js';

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

async function revokePresentedSession(client, request, config) {
  const token = readCookie(request, config.userCookieName);
  if (!token) return;
  const { rows } = await client.query('SELECT id FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  if (rows[0]) await revokeAuthSession(client, rows[0].id);
}

export function createAuthRouter({ pool, config }) {
  const router = Router();
  const cookieOptions = { path: '/', secure: config.cookieSecure };

  router.post('/signup', asyncHandler(async (request, response) => {
    const { nickname, key } = nicknameInput(request.body);
    const token = newToken();
    let result;
    try {
      result = await retryableTransaction(pool, async (client) => {
        // Session revocation locks devices before users, matching QR claims.
        await revokePresentedSession(client, request, config);
        const user = (await client.query(`
          INSERT INTO users (nickname, nickname_key, point_balance)
          VALUES ($1, $2, 5000) RETURNING id, nickname, point_balance
        `, [nickname, key])).rows[0];
        const transaction = (await client.query(`
          INSERT INTO point_transactions (user_id, type, amount, balance_after, description, event_key)
          VALUES ($1, 'SIGNUP_BONUS', 5000, 5000, '가입 축하 포인트', $2) RETURNING id
        `, [user.id, `signup:${user.id}`])).rows[0];
        await client.query(`
          INSERT INTO auth_sessions (user_id, token_hash, expires_at)
          VALUES ($1, $2, $3)
        `, [user.id, hashToken(token), new Date(Date.now() + config.userSessionMs)]);
        return { ...authData(user), signupBonus: { amount: 5000, transactionId: transaction.id } };
      });
    } catch (error) {
      if (error.code === '23505' && error.constraint === 'users_nickname_key_key') {
        throw new ApiError(409, 'NICKNAME_TAKEN', '이미 사용 중인 닉네임이에요. 로그인해주세요.');
      }
      throw error;
    }
    setSessionCookie(response, config.userCookieName, token, { ...cookieOptions, maxAgeMs: config.userSessionMs });
    json(response, result, 201);
  }));

  router.post('/login', asyncHandler(async (request, response) => {
    const { key } = nicknameInput(request.body);
    const token = newToken();
    const result = await retryableTransaction(pool, async (client) => {
      await revokePresentedSession(client, request, config);
      const user = (await client.query(`
        SELECT id, nickname, point_balance FROM users WHERE nickname_key = $1 FOR UPDATE
      `, [key])).rows[0];
      if (!user) throw new ApiError(404, 'USER_NOT_FOUND', '아직 가입하지 않은 닉네임이에요. 먼저 가입해주세요.');
      await client.query(`
        INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)
      `, [user.id, hashToken(token), new Date(Date.now() + config.userSessionMs)]);
      return authData(user);
    });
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
