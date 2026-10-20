import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createApiConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { runDeviceCommand } from '../src/device-cli.js';
import { runAdminCommand } from '../src/admin-cli.js';
import { ApiError } from '../src/lib/http.js';
import { retryableTransaction } from '../src/lib/db.js';
import { recordActivity, recordFailedActivity } from '../src/services/activity.js';
import { endLinks, lockLinkScope } from '../src/services/links.js';
import { integrationTestOptions, isolatedDatabase } from './helpers/database.js';

async function setup(t) {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const config = createApiConfig({ AUTH_RATE_LIMIT_PER_MINUTE: '10000' });
  const server = createServer(createApp({ pool, config }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path, { method = 'GET', body, cookie, headers = {} } = {}) {
    const response = await fetch(`${base}${path}`, { method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: response.status === 204 ? null : await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const command = (...args) => runDeviceCommand({ pool, config, args });
  const signup = (nickname) => request('/auth/signup', { method: 'POST', body: { nickname } });
  const login = (nickname, cookie) => request('/auth/login', { method: 'POST', body: { nickname }, cookie });
  async function device() {
    const prepared = await command('create', '--name', '활동 검증 기기');
    const registered = await request('/device-auth/register', { method: 'POST', body: {
      enrollmentCode: prepared.enrollmentCode,
      location: { latitude: 37.5, longitude: 127, capturedAt: '2026-10-20T00:00:00Z' },
    } });
    assert.equal(registered.status, 201);
    return { ...prepared, cookie: registered.cookie };
  }
  const claim = (target, account) => request('/device-links/claim', {
    method: 'POST', body: { token: target.qr.token }, cookie: account.cookie,
  });
  return { pool, request, command, signup, login, device, claim };
}

test('failure logging contains safe identifiers and preserves the original error if logging fails', async (t) => {
  const writes = [];
  const pool = { query: async (sql, values) => { writes.push({ sql, values }); } };
  await recordFailedActivity(pool, { eventType: 'LOGIN' }, new ApiError(404, 'USER_NOT_FOUND', 'private nickname'));
  assert.equal(writes[0].values[0], null);
  assert.equal(writes[0].values[1], 'LOGIN');
  assert.equal(writes[0].values[2], 'FAILURE');
  assert.equal(writes[0].values[3], 'USER_NOT_FOUND');
  assert.ok(!JSON.stringify(writes).includes('private nickname'));
  assert.match(writes[0].values[7], /^[a-f\d-]{36}$/);
  const errors = [];
  t.mock.method(console, 'error', (...values) => errors.push(values));
  await recordFailedActivity({ query: async () => { throw new Error('secret SQL or token'); } },
    { eventType: 'DEVICE_CLAIM' }, new Error('secret request'));
  assert.deepEqual(errors, [['MEMBER_ACTIVITY_LOG_FAILED']]);
});

test('successful activity logging propagates failure so the caller can roll back the transition', async () => {
  const expected = new Error('unavailable');
  await assert.rejects(recordActivity({ query: async () => { throw expected; } }, { eventType: 'SIGNUP' }),
    (error) => error === expected);
});

test('signup records one automatic login, restoration does not change activity, and explicit login advances it', integrationTestOptions, async (t) => {
  const { pool, request, signup, login } = await setup(t);
  const account = await signup('활동회원');
  assert.equal(account.status, 201);
  const userId = account.body.data.user.id;
  const initial = (await pool.query('SELECT * FROM users WHERE id=$1', [userId])).rows[0];
  assert.ok(initial.last_login_at);
  assert.equal(initial.last_device_access_at, null);
  const initialLogs = (await pool.query('SELECT * FROM member_access_logs WHERE user_id=$1', [userId])).rows;
  assert.equal(initialLogs.length, 1);
  assert.equal(initialLogs[0].event_type, 'SIGNUP');
  assert.equal(initialLogs[0].result, 'SUCCESS');
  assert.equal((await pool.query(`SELECT l.occurred_at=u.last_login_at AS matches
    FROM member_access_logs l JOIN users u ON u.id=l.user_id WHERE u.id=$1`, [userId])).rows[0].matches, true);
  for (const path of ['/auth/me', '/points', '/device-links/current']) {
    assert.equal((await request(path, { cookie: account.cookie })).status, 200);
  }
  assert.equal((await pool.query('SELECT last_login_at FROM users WHERE id=$1', [userId])).rows[0].last_login_at.getTime(), initial.last_login_at.getTime());
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_access_logs WHERE user_id=$1', [userId])).rows[0].n, 1);
  const failed = await login('없는닉네임', account.cookie);
  assert.equal(failed.status, 404);
  const failedLog = (await pool.query("SELECT * FROM member_access_logs WHERE result='FAILURE'")).rows[0];
  assert.equal(failedLog.user_id, null);
  assert.equal(failedLog.result_code, 'USER_NOT_FOUND');
  assert.equal((await request('/auth/me', { cookie: account.cookie })).status, 200);
  assert.equal((await login('활동회원', account.cookie)).status, 200);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM member_access_logs WHERE user_id=$1 AND event_type='LOGIN'", [userId])).rows[0].n, 1);
  assert.ok((await pool.query('SELECT last_login_at FROM users WHERE id=$1', [userId])).rows[0].last_login_at >= initial.last_login_at);
});

test('connection retry and reads preserve last access, while rejected access survives rollback without secrets', integrationTestOptions, async (t) => {
  const { pool, request, signup, device, claim } = await setup(t);
  const target = await device();
  const member = await signup('접근회원');
  const other = await signup('접근거절회원');
  const linked = await claim(target, member);
  assert.equal(linked.status, 200);
  const linkId = linked.body.data.link.id;
  assert.equal((await claim(target, member)).body.data.link.id, linkId);
  assert.equal((await request('/device-links/current', { cookie: member.cookie })).status, 200);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).status, 200);
  const timing = (await pool.query(`SELECT u.last_device_access_at=l.linked_at AS same_access,
    a.occurred_at=l.linked_at AS same_event FROM users u JOIN device_link_sessions l ON l.user_id=u.id
    JOIN member_access_logs a ON a.link_id=l.id AND a.event_type='DEVICE_CLAIM' WHERE l.id=$1`, [linkId])).rows;
  assert.deepEqual(timing, [{ same_access: true, same_event: true }]);
  const denied = await claim(target, other);
  assert.equal(denied.body.error.code, 'DEVICE_IN_USE');
  const failedLog = (await pool.query("SELECT * FROM member_access_logs WHERE user_id=$1 AND result='FAILURE'", [other.body.data.user.id])).rows[0];
  assert.equal(failedLog.device_id, target.device.id);
  assert.equal(failedLog.link_id, null);
  assert.equal(failedLog.result_code, 'DEVICE_IN_USE');
  assert.equal((await pool.query('SELECT last_device_access_at FROM users WHERE id=$1', [other.body.data.user.id])).rows[0].last_device_access_at, null);
  assert.equal((await request('/device-links/claim', { method: 'POST', body: { token: 'bad secret' }, cookie: other.cookie })).status, 400);
  assert.ok(!JSON.stringify((await pool.query('SELECT * FROM member_access_logs')).rows).includes(target.qr.token));
  assert.equal((await request(`/device-links/current?linkId=${linkId}`, { method: 'DELETE', cookie: member.cookie })).status, 204);
  await request(`/device-links/current?linkId=${linkId}`, { method: 'DELETE', cookie: member.cookie });
  const ended = (await pool.query("SELECT * FROM member_access_logs WHERE link_id=$1 AND event_type='DEVICE_RELEASE'", [linkId])).rows;
  assert.equal(ended.length, 1);
  assert.equal(ended[0].result_code, 'USER_RELEASE');
});

test('cleanup records the earlier expiry exactly once and later administrative actions preserve it', integrationTestOptions, async (t) => {
  const { pool, request, signup, device, claim, command } = await setup(t);
  const target = await device();
  const account = await signup('만료기록회원');
  const linked = await claim(target, account);
  const linkId = linked.body.data.link.id;
  await pool.query(`UPDATE device_link_sessions SET linked_at=clock_timestamp()-interval '2 hours',
    link_expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1`, [linkId]);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).body.data.link, null);
  await command('disable', '--id', target.device.id);
  const row = (await pool.query(`SELECT l.status,l.end_reason,l.released_at=l.link_expires_at AS actual_expiry,
    a.occurred_at=l.released_at AS actual_event FROM device_link_sessions l JOIN member_access_logs a
    ON a.link_id=l.id AND a.event_type='DEVICE_RELEASE' WHERE l.id=$1`, [linkId])).rows;
  assert.deepEqual(row, [{ status: 'EXPIRED', end_reason: 'LINK_EXPIRED', actual_expiry: true, actual_event: true }]);
  // Even a late endLinks caller with only an ID cannot rewrite an existing end reason or event.
  await retryableTransaction(pool, async (client) => {
    await lockLinkScope(client, { deviceIds: [target.device.id] });
    await endLinks(client, [{ id: linkId }], 'RELEASED', 'MEMBER_WITHDRAWN');
  });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM member_access_logs WHERE link_id=$1 AND event_type='DEVICE_RELEASE'", [linkId])).rows[0].n, 1);
  assert.equal((await pool.query('SELECT end_reason FROM device_link_sessions WHERE id=$1', [linkId])).rows[0].end_reason, 'LINK_EXPIRED');

  const authTarget = await device();
  const authLink = (await claim(authTarget, account)).body.data.link;
  await pool.query(`UPDATE device_link_sessions SET linked_at=clock_timestamp()-interval '2 hours',
    link_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1`, [authLink.id]);
  await pool.query(`UPDATE auth_sessions SET created_at=clock_timestamp()-interval '2 hours',
    expires_at=clock_timestamp()-interval '1 hour' WHERE user_id=$1`, [account.body.data.user.id]);
  assert.equal((await request('/device/connection', { cookie: authTarget.cookie })).body.data.link, null);
  const authEnd = (await pool.query(`SELECT l.end_reason,l.released_at=a.expires_at AS actual_expiry
    FROM device_link_sessions l JOIN auth_sessions a ON a.id=l.auth_session_id WHERE l.id=$1`, [authLink.id])).rows[0];
  assert.deepEqual(authEnd, { end_reason: 'AUTH_EXPIRED', actual_expiry: true });
});

test('withdrawn members cannot authenticate or reconnect and the device no longer exposes them', integrationTestOptions, async (t) => {
  const { pool, request, signup, login, device, claim } = await setup(t);
  const target = await device();
  const account = await signup('탈퇴검증회원');
  const userId = account.body.data.user.id;
  const linked = await claim(target, account);
  await pool.query("UPDATE users SET status='WITHDRAWN',withdrawn_at=clock_timestamp() WHERE id=$1", [userId]);
  for (const path of ['/auth/me', '/points', '/coupons', '/device-links/current']) {
    assert.equal((await request(path, { cookie: account.cookie })).status, 401, path);
  }
  assert.equal((await claim(target, account)).status, 401);
  assert.equal((await login('탈퇴검증회원')).body.error.code, 'MEMBER_WITHDRAWN');
  assert.equal((await request('/device/connection', { cookie: target.cookie })).body.data.link, null);
  const link = (await pool.query('SELECT end_reason FROM device_link_sessions WHERE id=$1', [linked.body.data.link.id])).rows[0];
  assert.equal(link.end_reason, 'MEMBER_WITHDRAWN');
});

test('member operations keep administrator versions increasing even when a previous write advanced beyond the clock', integrationTestOptions, async (t) => {
  const { pool, signup, login, device, claim, request } = await setup(t);
  const account = await signup('버전검증회원');
  const userId = account.body.data.user.id;
  let previous = (await pool.query(`UPDATE users SET updated_at = clock_timestamp() + interval '1 minute'
    WHERE id=$1 RETURNING updated_at`, [userId])).rows[0].updated_at;
  const checkAdvanced = async () => {
    const current = (await pool.query('SELECT updated_at FROM users WHERE id=$1', [userId])).rows[0].updated_at;
    assert.ok(current > previous, 'A user mutation must not revive an old administrator version.');
    previous = current;
  };
  const loggedIn = await login('버전검증회원', account.cookie);
  assert.equal(loggedIn.status, 200);
  await checkAdvanced();
  const target = await device();
  const linked = await claim(target, loggedIn);
  assert.equal(linked.status, 200);
  await checkAdvanced();
  assert.equal((await request('/device-links/current/discharge', { method: 'POST', cookie: loggedIn.cookie,
    body: { linkId: linked.body.data.link.id } })).status, 200);
  await checkAdvanced();
  const product = (await pool.query(`INSERT INTO shop_products(name,brand,price_points)
    VALUES('검증 상품','검증',500) RETURNING id`)).rows[0];
  assert.equal((await request('/redemptions', { method: 'POST', cookie: loggedIn.cookie,
    body: { productId: product.id }, headers: { 'Idempotency-Key': 'activity-version-check' } })).status, 201);
  await checkAdvanced();
});

test('administrator log reads finalize an idle expiration once without a later device or user request', integrationTestOptions, async (t) => {
  const { pool, request, signup, device, claim } = await setup(t);
  await runAdminCommand({ pool, args: ['create', '--username', 'activityadmin', '--role', 'OWNER'], password: 'activity-test-password' });
  const admin = await request('/admin/auth/login', { method: 'POST',
    body: { username: 'activityadmin', password: 'activity-test-password' } });
  assert.equal(admin.status, 200);
  const target = await device();
  const account = await signup('관리조회만료회원');
  const linkId = (await claim(target, account)).body.data.link.id;
  await pool.query(`UPDATE device_link_sessions SET linked_at=clock_timestamp()-interval '2 hours',
    link_expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1`, [linkId]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM member_access_logs WHERE event_type='DEVICE_RELEASE'")).rows[0].n, 0);

  const paths = ['/admin/access-logs?eventType=DEVICE_RELEASE',
    `/admin/users/${account.body.data.user.id}/access-logs?eventType=DEVICE_RELEASE`,
    `/admin/devices/${target.device.id}/access-logs?eventType=DEVICE_RELEASE`];
  const views = await Promise.all(paths.map((path) => request(path, { cookie: admin.cookie })));
  for (const view of views) {
    assert.equal(view.status, 200);
    assert.equal(view.body.data.items.length, 1);
    const log = view.body.data.items[0];
    assert.equal(log.linkId, linkId);
    assert.equal(log.status, 'EXPIRED');
    assert.equal(log.endReason, 'LINK_EXPIRED');
    assert.ok(log.releasedAt);
    assert.ok(log.durationSeconds >= 3599 && log.durationSeconds <= 3601);
  }
  const persisted = (await pool.query(`SELECT l.released_at=l.link_expires_at AS exact_expiry,
    m.occurred_at=l.released_at AS exact_event, m.recorded_at>m.occurred_at AS observed_later
    FROM device_link_sessions l JOIN member_access_logs m ON m.link_id=l.id
    WHERE l.id=$1 AND m.event_type='DEVICE_RELEASE'`, [linkId])).rows;
  assert.deepEqual(persisted, [{ exact_expiry: true, exact_event: true, observed_later: true }]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM device_occupancies WHERE active_link_id=$1', [linkId])).rows[0].n, 0);
  await request(paths[0], { cookie: admin.cookie });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM member_access_logs WHERE link_id=$1 AND event_type='DEVICE_RELEASE'", [linkId])).rows[0].n, 1);
});
