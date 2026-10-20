import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createApiConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { hashAdminPassword, verifyAdminPassword, ADMIN_PERMISSIONS } from '../src/lib/admin-auth.js';
import { hashToken } from '../src/lib/security.js';
import { requestPolicy } from '../src/lib/request-policy.js';
import { runAdminCommand } from '../src/admin-cli.js';
import { integrationTestOptions, isolatedDatabase, migrationDirectory } from './helpers/database.js';

const origin = 'http://localhost:5175';
const password = 'Integration-admin-Password!';

async function setup(t) {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  for (const [username, role] of [['owner', 'OWNER'], ['operator', 'OPERATOR'], ['viewer', 'VIEWER']]) {
    await runAdminCommand({ pool, args: ['create', '--username', username, '--role', role], password });
  }
  const server = createServer(createApp({ pool, config: { allowedOrigins: [origin], adminAuthRateLimit: 1000 } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path, { method = 'GET', cookie, body, key } = {}) {
    const response = await fetch(`${base}${path}`, { method, headers: { Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { response, body: response.status === 204 ? null : await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function login(username = 'owner') {
    const result = await request('/admin/auth/login', { method: 'POST', body: { username, password } });
    assert.equal(result.response.status, 200);
    return result.cookie;
  }
  async function signup(nickname = '관리회원') {
    const result = await request('/auth/signup', { method: 'POST', body: { nickname } });
    assert.equal(result.response.status, 201);
    return { id: result.body.data.user.id, cookie: result.cookie };
  }
  return { pool, request, login, signup };
}

test('administrator password hashing is salted scrypt and roles expose least privilege', async () => {
  const first = await hashAdminPassword(password);
  const second = await hashAdminPassword(password);
  assert.notEqual(first, second);
  assert.match(first, /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.equal(await verifyAdminPassword(password, first), true);
  assert.equal(await verifyAdminPassword(`${password}wrong`, first), false);
  assert.equal(await verifyAdminPassword(password, 'invalid'), false);
  await assert.rejects(() => hashAdminPassword('short'));
  assert.ok(!ADMIN_PERMISSIONS.VIEWER.includes('users:update'));
  assert.ok(!ADMIN_PERMISSIONS.OPERATOR.includes('users:withdraw'));
  assert.ok(ADMIN_PERMISSIONS.OWNER.includes('users:withdraw'));
});

test('administrator login has its own rate limit and dashboard preflight permits PATCH', () => {
  const config = createApiConfig({ ADMIN_AUTH_RATE_LIMIT_PER_MINUTE: '1' });
  const policy = requestPolicy(config);
  const headers = {};
  const response = { set(name, value) { headers[name] = value; return this; }, vary() {}, sendStatus(value) { return value; } };
  let error;
  const invoke = (path) => {
    error = undefined;
    policy({ method: 'POST', path, ip: '127.0.0.1', get: () => undefined }, response, (nextError) => { error = nextError; });
    return error;
  };
  assert.equal(invoke('/api/ADMIN/auth/Login/'), undefined);
  assert.equal(invoke('/api/admin/auth/login').status, 429);
  assert.equal(invoke('/api/auth/login'), undefined);
  assert.equal(policy({ method: 'OPTIONS', get: (name) => name === 'origin' ? config.allowedOrigins[0] : undefined }, response, () => {}), 204);
  assert.match(headers['Access-Control-Allow-Methods'], /PATCH/);
});

test('administrator migration preserves old timestamps and explicitly marks historical gaps', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  const files = Object.fromEntries(await Promise.all(['001_initial_schema.sql', '002_discharge_rewards.sql']
    .map(async (name) => [name, await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8')])));
  const directory = await migrationDirectory(t, files);
  await migrate(pool, { migrationsDirectory: directory });
  const original = (await pool.query(`INSERT INTO users (nickname, nickname_key, point_balance, created_at, updated_at)
    VALUES ('기존회원', '기존회원', 123, '2026-01-01T01:02:03.123456Z', '2026-01-02T01:02:03.123456Z') RETURNING *`)).rows[0];
  const applied = await migrate(pool);
  assert.deepEqual(applied.applied, ['003_admin_management.sql']);
  const upgraded = (await pool.query('SELECT * FROM users WHERE id=$1', [original.id])).rows[0];
  assert.equal(upgraded.created_at.toISOString(), original.created_at.toISOString());
  assert.equal(upgraded.updated_at.toISOString(), original.updated_at.toISOString());
  assert.equal(upgraded.point_balance, 123);
  assert.equal(upgraded.last_login_at, null);
  assert.equal(upgraded.last_device_access_at, null);
  assert.equal(upgraded.activity_has_earlier_gap, true);
  assert.ok(upgraded.activity_tracking_started_at);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_access_logs')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM admin_accounts')).rows[0].n, 0);
});

test('administrator authentication is separate, hashed, revocable and role restricted', integrationTestOptions, async (t) => {
  const { pool, request, login, signup } = await setup(t);
  const user = await signup();
  assert.equal((await request('/admin/users')).response.status, 401);
  assert.equal((await request('/admin/users', { cookie: user.cookie })).response.status, 401);
  const invalid = await request('/admin/auth/login', { method: 'POST', body: { username: 'owner', password: 'wrong' } });
  assert.equal(invalid.response.status, 401);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM admin_sessions')).rows[0].n, 0);
  const owner = await login();
  const token = decodeURIComponent(owner.split('=')[1]);
  assert.equal((await pool.query('SELECT token_hash FROM admin_sessions')).rows[0].token_hash, hashToken(token));
  assert.equal((await request('/auth/me', { cookie: owner })).response.status, 401);
  const viewer = await login('viewer');
  assert.equal((await request('/admin/users', { cookie: viewer })).response.status, 200);
  assert.equal((await request(`/admin/users/${user.id}`, { method: 'PATCH', cookie: viewer, key: randomUUID(),
    body: { nickname: '권한없음', reason: 'test', expectedUpdatedAt: new Date().toISOString() } })).response.status, 403);
  const operator = await login('operator');
  assert.equal((await request(`/admin/users/${user.id}/withdrawal`, { method: 'POST', cookie: operator, key: randomUUID(),
    body: { reason: 'test', expectedUpdatedAt: new Date().toISOString() } })).response.status, 403);
  await runAdminCommand({ pool, args: ['password', '--username', 'owner'], password: `${password}2` });
  assert.equal((await request('/admin/auth/me', { cookie: owner })).response.status, 401);
  await assert.rejects(() => runAdminCommand({ pool, args: ['create', '--username', 'bad', '--password', 'exposed'], password }));
});

test('nickname changes revoke all sessions and links, audit once, and replay atomically', integrationTestOptions, async (t) => {
  const { pool, request, login, signup } = await setup(t);
  const cookie = await login();
  const user = await signup();
  const second = await request('/auth/login', { method: 'POST', body: { nickname: '관리회원' } });
  const auth = (await pool.query('SELECT id FROM auth_sessions WHERE user_id = $1 ORDER BY created_at LIMIT 1', [user.id])).rows[0];
  const device = (await pool.query('INSERT INTO devices (name, qr_token) VALUES ($1, $2) RETURNING id', ['테스트 기기', randomUUID()])).rows[0];
  const link = (await pool.query(`INSERT INTO device_link_sessions (user_id, auth_session_id, device_id, link_expires_at)
    VALUES ($1, $2, $3, clock_timestamp() + interval '10 minutes') RETURNING id`, [user.id, auth.id, device.id])).rows[0];
  await pool.query('INSERT INTO device_occupancies (device_id, active_link_id) VALUES ($1, $2)', [device.id, link.id]);
  const before = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
  const body = { nickname: '새관리회원', reason: '회원 요청으로 닉네임 정정', expectedUpdatedAt: before.updatedAt };
  const key = randomUUID();
  const [first, duplicate] = await Promise.all([1, 2].map(() => request(`/admin/users/${user.id}`, { method: 'PATCH', cookie, key, body })));
  assert.equal(first.response.status, 200);
  assert.equal(duplicate.response.status, 200);
  assert.deepEqual(first.body, duplicate.body);
  assert.equal(first.body.data.nickname, body.nickname);
  assert.equal(first.body.data.currentLink, null);
  assert.equal((await request('/auth/me', { cookie: user.cookie })).response.status, 401);
  assert.equal((await request('/auth/me', { cookie: second.cookie })).response.status, 401);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL', [user.id])).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM device_occupancies')).rows[0].n, 0);
  const ended = (await pool.query('SELECT * FROM device_link_sessions WHERE id = $1', [link.id])).rows[0];
  assert.equal(ended.status, 'RELEASED');
  assert.equal(ended.end_reason, 'ADMIN_NICKNAME_CHANGED');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM admin_audit_logs')).rows[0].n, 1);
  const correlations = (await pool.query(`SELECT a.correlation_id = m.correlation_id AS matches
    FROM admin_audit_logs a JOIN member_access_logs m ON m.user_id = a.target_id
    WHERE a.action = 'USER_UPDATED' AND m.event_type = 'DEVICE_RELEASE'`)).rows;
  assert.deepEqual(correlations, [{ matches: true }]);
  const changedPayload = await request(`/admin/users/${user.id}`, { method: 'PATCH', cookie, key, body: { ...body, nickname: '다른닉네임' } });
  assert.equal(changedPayload.response.status, 409);
  assert.equal(changedPayload.body.error.code, 'IDEMPOTENCY_CONFLICT');
  const stale = await request(`/admin/users/${user.id}`, { method: 'PATCH', cookie, key: randomUUID(), body: { ...body, nickname: '다른닉네임' } });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT');
  assert.equal((await request(`/admin/users/${user.id}/audit-logs`, { cookie })).body.data.items[0].adminName, 'owner');
});

test('withdrawal preserves history, denies reuse/login and includes operator and reason', integrationTestOptions, async (t) => {
  const { pool, request, login, signup } = await setup(t);
  const cookie = await login();
  const user = await signup('탈퇴대상');
  const before = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
  const key = randomUUID();
  const body = { reason: '회원 요청에 따른 탈퇴 처리', expectedUpdatedAt: before.updatedAt };
  const result = await request(`/admin/users/${user.id}/withdrawal`, { method: 'POST', cookie, key, body });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.data.status, 'WITHDRAWN');
  assert.ok(result.body.data.withdrawnAt);
  assert.equal(result.body.data.withdrawal.adminName, 'owner');
  assert.equal(result.body.data.withdrawal.reason, body.reason);
  assert.deepEqual((await request(`/admin/users/${user.id}/withdrawal`, { method: 'POST', cookie, key, body })).body, result.body);
  assert.equal((await request('/auth/me', { cookie: user.cookie })).response.status, 401);
  assert.equal((await request('/auth/login', { method: 'POST', body: { nickname: '탈퇴대상' } })).response.status, 403);
  assert.equal((await request('/auth/signup', { method: 'POST', body: { nickname: '탈퇴대상' } })).response.status, 409);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM point_transactions WHERE user_id = $1', [user.id])).rows[0].n, 1);
  assert.equal((await request('/admin/users?status=WITHDRAWN', { cookie })).body.data.items.length, 1);
  const summary = (await request('/admin/summary', { cookie })).body.data;
  assert.equal(summary.users.withdrawn, 1);
});

test('concurrent edits accept one version and filters/logs preserve unknown historical values', integrationTestOptions, async (t) => {
  const { pool, request, login, signup } = await setup(t);
  const cookie = await login();
  const user = await signup();
  // A future timestamp makes advancement independent of wall-clock resolution.
  await pool.query("UPDATE users SET updated_at = date_trunc('milliseconds', clock_timestamp()) + interval '1 hour' WHERE id = $1", [user.id]);
  const before = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
  assert.equal(before.activityCoverage.login.hasEarlierGap, false);
  const results = await Promise.all(['수정하나', '수정둘째'].map((nickname) => request(`/admin/users/${user.id}`, {
    method: 'PATCH', cookie, key: randomUUID(), body: { nickname, reason: '동시 변경 검사', expectedUpdatedAt: before.updatedAt },
  })));
  assert.deepEqual(results.map((r) => r.response.status).sort(), [200, 409]);
  assert.equal(Date.parse(results.find((r) => r.response.status === 200).body.data.updatedAt), Date.parse(before.updatedAt) + 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM admin_audit_logs')).rows[0].n, 1);
  await pool.query(`UPDATE users SET last_login_at = NULL, last_device_access_at = NULL,
    activity_has_earlier_gap = true WHERE id = $1`, [user.id]);
  const unknown = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
  assert.equal(unknown.lastLoginAt, null);
  assert.equal(unknown.lastDeviceAccessAt, null);
  assert.equal(unknown.activityCoverage.login.hasEarlierGap, true);
  const logs = await request(`/admin/access-logs?userId=${user.id}&result=SUCCESS&limit=1`, { cookie });
  assert.equal(logs.response.status, 200);
  assert.ok(logs.body.data.items.every((row) => row.userId === user.id));
  assert.equal((await request('/admin/users?dateField=unknown', { cookie })).response.status, 400);
  assert.equal((await request('/admin/users?q=%25', { cookie })).body.data.items.length, 0);
  assert.equal((await request('/admin/access-logs?result=unknown', { cookie })).response.status, 400);
  assert.equal((await request('/admin/users?from=2026-10-21&to=2026-10-20', { cookie })).response.status, 400);
});

test('member and access log cursors retain PostgreSQL microseconds', integrationTestOptions, async (t) => {
  const { pool, request, login } = await setup(t);
  const cookie = await login();
  const ids = [];
  for (let index = 0; index < 4; index++) {
    const row = (await pool.query(`INSERT INTO users (nickname,nickname_key,created_at)
      VALUES ($1,$1,('2026-10-20T01:02:03.12345' || $2 || 'Z')::timestamptz) RETURNING id`, [`순서${index}`, index])).rows[0];
    ids.push(row.id);
    await pool.query(`INSERT INTO member_access_logs (user_id,event_type,result,occurred_at,correlation_id)
      VALUES ($1,'LOGIN','SUCCESS',('2026-10-20T01:02:03.12345' || $2 || 'Z')::timestamptz,$3)`, [row.id, index, randomUUID()]);
  }
  for (const path of ['/admin/users', '/admin/access-logs']) {
    let cursor;
    const seen = [];
    do {
      const page = (await request(`${path}?limit=1${cursor ? `&cursor=${cursor}` : ''}`, { cookie })).body.data;
      seen.push(...page.items.map((item) => path.endsWith('users') ? item.id : item.userId));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, ids.toReversed());
  }
});

test('withdrawal racing login and claim leaves no usable member session or occupancy', integrationTestOptions, async (t) => {
  const { pool, request, login, signup } = await setup(t);
  const cookie = await login();
  const user = await signup('탈퇴경합회원');
  const device = (await pool.query(`INSERT INTO devices (name,qr_token,registered_at,latitude,longitude,
    location_captured_at,location_updated_at,location_source)
    VALUES ('경합 기기',$1,clock_timestamp(),0,0,clock_timestamp(),clock_timestamp(),'ADMIN') RETURNING *`, [randomUUID()])).rows[0];
  const before = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
  const [withdrawal, loggedIn, claimed] = await Promise.all([
    request(`/admin/users/${user.id}/withdrawal`, { method: 'POST', cookie, key: randomUUID(),
      body: { reason: '동시 로그인 및 접근 중 탈퇴', expectedUpdatedAt: before.updatedAt } }),
    request('/auth/login', { method: 'POST', body: { nickname: '탈퇴경합회원' } }),
    request('/device-links/claim', { method: 'POST', cookie: user.cookie, body: { token: device.qr_token } }),
  ]);
  assert.ok([200, 409].includes(withdrawal.response.status));
  assert.ok([200, 403].includes(loggedIn.response.status));
  assert.ok([200, 401].includes(claimed.response.status));
  if (withdrawal.response.status === 409) {
    const current = (await request(`/admin/users/${user.id}`, { cookie })).body.data;
    assert.equal((await request(`/admin/users/${user.id}/withdrawal`, { method: 'POST', cookie, key: randomUUID(),
      body: { reason: '경합 완료 후 최신 정보로 탈퇴', expectedUpdatedAt: current.updatedAt } })).response.status, 200);
  }
  assert.equal((await pool.query('SELECT status FROM users WHERE id=$1', [user.id])).rows[0].status, 'WITHDRAWN');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [user.id])).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM device_link_sessions WHERE user_id=$1 AND status='LINKED'", [user.id])).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM device_occupancies WHERE device_id=$1', [device.id])).rows[0].n, 0);
  assert.equal((await request('/auth/me', { cookie: user.cookie })).response.status, 401);
  if (loggedIn.cookie) assert.equal((await request('/auth/me', { cookie: loggedIn.cookie })).response.status, 401);
});
