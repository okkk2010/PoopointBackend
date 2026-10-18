import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { hashToken } from '../src/lib/security.js';
import { integrationTestOptions, isolatedDatabase } from './helpers/database.js';

const origin = 'http://localhost:5173';

async function setup(t) {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const server = createServer(createApp({ pool, config: { publicAppOrigin: origin, allowedOrigins: [origin] } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (path, { method = 'GET', cookie, body } = {}) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        Origin: origin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = response.status === 204 ? null : await response.json();
    return { response, body: data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const signup = (nickname, cookie) => request('/auth/signup', { method: 'POST', body: { nickname }, cookie });
  const login = (nickname, cookie) => request('/auth/login', { method: 'POST', body: { nickname }, cookie });
  return { pool, request, signup, login };
}

test('nickname signup normalizes, issues a hashed session and grants exactly one 5000P bonus', integrationTestOptions, async (t) => {
  const { pool, request, signup, login } = await setup(t);
  const created = await signup(' ＯＺ_Lab ');
  assert.equal(created.response.status, 201);
  assert.equal(created.body.data.user.nickname, 'OZ_Lab');
  assert.equal(created.body.data.pointBalance, 5000);
  assert.equal(created.body.data.signupBonus.amount, 5000);
  assert.match(created.response.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(created.response.headers.get('set-cookie'), /SameSite=Lax/i);
  assert.match(created.response.headers.get('set-cookie'), /Path=\//i);
  assert.equal(created.body.data.token, undefined);
  const userId = created.body.data.user.id;
  const token = decodeURIComponent(created.cookie.split('=')[1]);
  const session = (await pool.query('SELECT token_hash, user_id FROM auth_sessions')).rows[0];
  assert.equal(session.user_id, userId);
  assert.equal(session.token_hash, hashToken(token));
  assert.notEqual(session.token_hash, token);
  const ledger = (await pool.query('SELECT * FROM point_transactions')).rows;
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].id, created.body.data.signupBonus.transactionId);
  assert.equal(ledger[0].event_key, `signup:${userId}`);
  assert.equal(ledger[0].amount, 5000);
  assert.equal(ledger[0].balance_after, 5000);

  const duplicate = await signup('oz_lab', created.cookie);
  assert.equal(duplicate.response.status, 409);
  assert.equal(duplicate.body.error.code, 'NICKNAME_TAKEN');
  const missing = await login('없는회원', created.cookie);
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, 'USER_NOT_FOUND');
  assert.equal((await request('/auth/me', { cookie: created.cookie })).response.status, 200);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM auth_sessions')).rows[0].count, 1);

  const loggedIn = await login('oZ_LaB', created.cookie);
  assert.equal(loggedIn.response.status, 200);
  assert.equal(loggedIn.body.data.user.id, userId);
  assert.equal(loggedIn.body.data.pointBalance, 5000);
  assert.equal(loggedIn.body.data.signupBonus, undefined);
  assert.equal((await request('/auth/me', { cookie: created.cookie })).response.status, 401);
  assert.equal((await request('/auth/me', { cookie: loggedIn.cookie })).response.status, 200);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 1);
});

test('nickname validation and concurrent duplicate signup leave no partial users or bonuses', integrationTestOptions, async (t) => {
  const { pool, request, signup } = await setup(t);
  for (const nickname of [undefined, null, 123, '', 'a', 'a b', '닉네임😀', '1234567890123', 'a.b']) {
    const invalid = await request('/auth/signup', { method: 'POST', body: { nickname } });
    assert.equal(invalid.response.status, 400, JSON.stringify(nickname));
    assert.equal(invalid.body.error.code, 'NICKNAME_INVALID');
  }
  const results = await Promise.all([signup('경쟁계정'), signup('경쟁계정')]);
  assert.deepEqual(results.map((result) => result.response.status).sort(), [201, 409]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM auth_sessions')).rows[0].count, 1);
});

test('concurrent login does not grant points and logout only revokes the presented session', integrationTestOptions, async (t) => {
  const { pool, request, signup, login } = await setup(t);
  const first = await signup('독립세션');
  const sessions = await Promise.all([login('독립세션'), login('독립세션')]);
  for (const session of sessions) {
    assert.equal(session.response.status, 200);
    assert.equal((await request('/auth/me', { cookie: session.cookie })).response.status, 200);
  }
  const logout = await request('/auth/logout', { method: 'POST', cookie: sessions[0].cookie });
  assert.equal(logout.response.status, 204);
  assert.match(logout.response.headers.get('set-cookie'), /poopoint_session=;/);
  assert.equal((await request('/auth/me', { cookie: sessions[0].cookie })).response.status, 401);
  assert.equal((await request('/auth/me', { cookie: sessions[1].cookie })).response.status, 200);
  assert.equal((await request('/auth/me', { cookie: first.cookie })).response.status, 200);
  assert.equal((await request('/auth/logout', { method: 'POST', cookie: sessions[0].cookie })).response.status, 204);
  assert.equal((await request('/auth/logout', { method: 'POST' })).response.status, 204);
  assert.equal((await pool.query('SELECT point_balance FROM users')).rows[0].point_balance, 5000);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 1);
});

test('expired sessions cannot read balances or history and re-login preserves the balance', integrationTestOptions, async (t) => {
  const { pool, request, signup, login } = await setup(t);
  const account = await signup('만료계정');
  await pool.query(`
    UPDATE auth_sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
    WHERE user_id = $1
  `, [account.body.data.user.id]);
  for (const path of ['/auth/me', '/points', '/point-transactions']) {
    const result = await request(path, { cookie: account.cookie });
    assert.equal(result.response.status, 401);
    assert.equal(result.body.error.code, 'UNAUTHENTICATED');
  }
  const restored = await login('만료계정', account.cookie);
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.data.pointBalance, 5000);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 1);
});

test('point history is scoped, filtered and paginated without losing timestamp microseconds', integrationTestOptions, async (t) => {
  const { pool, request, signup } = await setup(t);
  const first = await signup('포인트회원');
  const other = await signup('다른회원');
  const userId = first.body.data.user.id;
  const sameTime = '2026-01-01T00:00:00.123456Z';
  await pool.query('UPDATE point_transactions SET created_at = $1 WHERE user_id = $2', [sameTime, userId]);
  const product = (await pool.query(`
    INSERT INTO shop_products (name, brand, price_points) VALUES ('테스트 상품', '검증', 500) RETURNING id
  `)).rows[0];
  for (const [index, amount] of [500, 700].entries()) {
    const redemption = (await pool.query(`
      INSERT INTO redemptions (user_id, product_id, product_name_snapshot, price_points_snapshot)
      VALUES ($1, $2, '테스트 상품', $3) RETURNING id
    `, [userId, product.id, amount])).rows[0];
    await pool.query(`
      INSERT INTO point_transactions (user_id, type, amount, balance_after, description, event_key, redemption_id, created_at)
      VALUES ($1, 'SHOP_REDEMPTION', $2, $3, '테스트 상품', $4, $5, $6)
    `, [userId, -amount, index === 0 ? 4500 : 3800, `redemption:${redemption.id}`, redemption.id,
      index === 0 ? sameTime : '2026-01-01T00:00:00.123457Z']);
  }
  await pool.query('UPDATE users SET point_balance = 3800, updated_at = now() WHERE id = $1', [userId]);
  const balance = await request('/points', { cookie: first.cookie });
  assert.equal(balance.body.data.balance, 3800);
  assert.ok(Number.isFinite(Date.parse(balance.body.data.updatedAt)));

  const expectedIds = (await pool.query(`
    SELECT id FROM point_transactions WHERE user_id = $1 ORDER BY created_at DESC, id DESC
  `, [userId])).rows.map((row) => row.id);
  const actualIds = [];
  let cursor = null;
  do {
    const page = await request(`/point-transactions?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { cookie: first.cookie });
    assert.equal(page.response.status, 200);
    assert.equal(page.body.data.items.length, 1);
    actualIds.push(page.body.data.items[0].id);
    cursor = page.body.data.nextCursor;
    assert.ok(actualIds.length <= 3, 'pagination must terminate');
  } while (cursor);
  assert.deepEqual(actualIds, expectedIds);
  const earn = await request('/point-transactions?type=earn', { cookie: first.cookie });
  assert.equal(earn.body.data.items.length, 1);
  assert.equal(earn.body.data.items[0].title, '가입 축하 포인트');
  assert.equal(earn.body.data.items[0].description, '가입 축하 포인트');
  assert.equal(earn.body.data.items[0].amount, 5000);
  const spend = await request('/point-transactions?type=spend', { cookie: first.cookie });
  assert.deepEqual(spend.body.data.items.map((row) => row.amount).sort((a, b) => a - b), [-700, -500]);
  const otherHistory = await request('/point-transactions', { cookie: other.cookie });
  assert.equal(otherHistory.body.data.items.length, 1);
  assert.ok(!expectedIds.includes(otherHistory.body.data.items[0].id));

  for (const query of ['limit=0', 'limit=51', 'limit=1.5', 'limit=no', 'cursor=bad', 'type=invalid', 'type=earn&type=spend', 'limit=1&limit=2']) {
    const invalid = await request(`/point-transactions?${query}`, { cookie: first.cookie });
    assert.equal(invalid.response.status, 400, query);
  }
});

test('login replacement and logout release only links belonging to the old session', integrationTestOptions, async (t) => {
  const { pool, request, signup, login } = await setup(t);
  const first = await signup('연결해제회원');
  const second = await login('연결해제회원');
  const userId = first.body.data.user.id;
  const firstToken = decodeURIComponent(first.cookie.split('=')[1]);
  const oldSession = (await pool.query('SELECT id FROM auth_sessions WHERE token_hash = $1', [hashToken(firstToken)])).rows[0];
  const device = (await pool.query(`
    INSERT INTO devices (name, qr_token, registered_at, latitude, longitude,
      location_captured_at, location_updated_at, location_source)
    VALUES ('인증 교체 검증', $1, now(), 37.5, 127, now(), now(), 'DEVICE') RETURNING id
  `, [randomUUID()])).rows[0];
  const link = (await pool.query(`
    INSERT INTO device_link_sessions (device_id, user_id, auth_session_id, link_expires_at)
    VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING id
  `, [device.id, userId, oldSession.id])).rows[0];
  await pool.query('INSERT INTO device_occupancies (device_id, active_link_id) VALUES ($1, $2)', [device.id, link.id]);
  assert.equal((await request('/auth/logout', { method: 'POST', cookie: second.cookie })).response.status, 204);
  assert.equal((await pool.query('SELECT status FROM device_link_sessions WHERE id = $1', [link.id])).rows[0].status, 'LINKED');
  const replacement = await login('연결해제회원', first.cookie);
  assert.equal(replacement.response.status, 200);
  assert.equal((await pool.query('SELECT status FROM device_link_sessions WHERE id = $1', [link.id])).rows[0].status, 'RELEASED');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 0);
  assert.equal((await request('/auth/me', { cookie: replacement.cookie })).response.status, 200);
});
