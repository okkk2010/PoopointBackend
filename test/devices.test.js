import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createApiConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { runDeviceCommand } from '../src/device-cli.js';
import { hashToken, newToken } from '../src/lib/security.js';
import { retryableTransaction } from '../src/lib/db.js';
import { revokeAuthSession } from '../src/services/links.js';
import { validateLocation } from '../src/routes/devices.js';
import { integrationTestOptions, isolatedDatabase } from './helpers/database.js';

const location = { latitude: 37.5665, longitude: 126.978, accuracyMeters: 12, capturedAt: '2026-10-18T01:02:03.000Z' };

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
  async function request(path, { method = 'GET', body, cookie } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, ...(text ? JSON.parse(text) : {}), cookie: response.headers.get('set-cookie')?.split(';')[0], headers: response.headers };
  }
  const command = (...args) => runDeviceCommand({ pool, config, args });
  let nextUser = 0;
  async function auth(existingUserId) {
    const user = existingUserId ? (await pool.query('SELECT * FROM users WHERE id = $1', [existingUserId])).rows[0]
      : (await pool.query(`INSERT INTO users (nickname, nickname_key, point_balance)
          VALUES ($1, lower($1), 5000) RETURNING *`, [`DeviceUser${nextUser++}`])).rows[0];
    const token = newToken();
    const session = (await pool.query(`INSERT INTO auth_sessions (user_id, token_hash, expires_at)
      VALUES ($1, $2, now() + interval '1 day') RETURNING id`, [user.id, hashToken(token)])).rows[0];
    return { user, session, cookie: `${config.userCookieName}=${token}` };
  }
  async function device(name = 'Test device') {
    const prepared = await command('create', '--name', name);
    const registered = await request('/device-auth/register', { method: 'POST', body: { enrollmentCode: prepared.enrollmentCode, location } });
    assert.equal(registered.status, 201);
    return { ...prepared, cookie: registered.cookie };
  }
  const claim = (target, user) => request('/device-links/claim', { method: 'POST', body: { token: target.qr.token }, cookie: user.cookie });
  return { pool, config, request, command, auth, device, claim };
}

test('device location input rejects missing, malformed and impossible UTC dates', () => {
  assert.throws(() => validateLocation(), { code: 'DEVICE_LOCATION_REQUIRED' });
  for (const invalid of [
    {}, [], 'gps', { ...location, latitude: '37' }, { ...location, latitude: Infinity },
    { ...location, latitude: 91 }, { ...location, longitude: -181 },
    { ...location, accuracyMeters: null }, { ...location, accuracyMeters: -1 },
    { ...location, accuracyMeters: NaN }, { ...location, capturedAt: '2026-02-31T01:02:03Z' },
    { ...location, capturedAt: '2026-10-18' }, { ...location, capturedAt: '2026-10-18T01:02:03+09:00' },
  ]) assert.throws(() => validateLocation(invalid), { code: 'DEVICE_LOCATION_INVALID' });
  assert.deepEqual(validateLocation({ ...location, latitude: 0, longitude: 0, accuracyMeters: undefined }),
    { ...location, latitude: 0, longitude: 0, accuracyMeters: null });
});

test('registration is atomic, sets a separate persistent cookie, and exposes only registered map devices', integrationTestOptions, async (t) => {
  const { pool, request, command, auth } = await setup(t);
  const prepared = await command('create', '--name', 'Map device');
  const qrUrl = new URL(prepared.qr.url);
  assert.equal(qrUrl.origin, 'http://127.0.0.1:5173');
  assert.equal(qrUrl.pathname, '/connect');
  assert.equal(qrUrl.searchParams.get('token'), prepared.qr.token);
  assert.deepEqual((await request('/devices')).data, { items: [], nextCursor: null });
  assert.equal((await request(`/devices/${prepared.device.id}`)).status, 404);
  assert.equal((await request('/device-auth/me')).error.code, 'DEVICE_UNAUTHENTICATED');
  const user = await auth();
  assert.equal((await request('/device-auth/me', { cookie: user.cookie })).status, 401);

  for (const body of [
    { enrollmentCode: prepared.enrollmentCode },
    { enrollmentCode: prepared.enrollmentCode, location: { ...location, latitude: 91 } },
  ]) assert.equal((await request('/device-auth/register', { method: 'POST', body })).status, 400);
  assert.equal((await pool.query('SELECT used_at FROM device_enrollments')).rows[0].used_at, null);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_credentials')).rows[0].count, 0);
  assert.equal((await pool.query('SELECT registered_at FROM devices')).rows[0].registered_at, null);

  const registrationRequest = {
    method: 'POST', body: { enrollmentCode: prepared.enrollmentCode, location, deviceInfo: { browser: 'test' } },
  };
  const registrationAttempts = await Promise.all([
    request('/device-auth/register', registrationRequest), request('/device-auth/register', registrationRequest),
  ]);
  assert.deepEqual(registrationAttempts.map((attempt) => attempt.status).sort(), [201, 409]);
  const registered = registrationAttempts.find((attempt) => attempt.status === 201);
  assert.equal(registrationAttempts.find((attempt) => attempt.status === 409).error.code, 'ENROLLMENT_ALREADY_USED');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_credentials')).rows[0].count, 1);
  assert.equal(registered.status, 201);
  assert.match(registered.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(registered.headers.get('set-cookie'), /Path=\/api/i);
  assert.match(registered.headers.get('set-cookie'), /Max-Age=/i);
  assert.equal(registered.data.device.id, prepared.device.id);
  assert.equal(registered.data.device.stationId, null);
  assert.deepEqual(registered.data.qr.token, prepared.qr.token);
  assert.equal(registered.data.device.location.latitude, location.latitude);
  assert.ok(!JSON.stringify(registered.data).includes('credential'));
  const restored = await request('/device-auth/me', { cookie: registered.cookie });
  assert.deepEqual(restored.data, registered.data);
  assert.equal((await request('/auth/me', { cookie: registered.cookie })).status, 401);
  const duplicate = await request('/device-auth/register', { method: 'POST', body: { enrollmentCode: prepared.enrollmentCode, location } });
  assert.equal(duplicate.error.code, 'ENROLLMENT_ALREADY_USED');
  const listing = await request('/devices');
  assert.equal(listing.headers.get('cache-control'), 'no-store');
  assert.equal(listing.data.items.length, 1);
  assert.equal(listing.data.items[0].location.latitude, location.latitude);
  assert.equal(listing.data.items[0].isMapVisible, undefined);
  assert.equal(listing.data.items[0].qr, undefined);
  assert.equal(listing.data.items[0].qrToken, undefined);
  await command('hide', '--id', prepared.device.id);
  assert.equal((await request('/devices')).data.items.length, 0);
  assert.equal((await request(`/devices/${prepared.device.id}`)).status, 404);
});

test('concurrent users create one occupancy; retries preserve TTL and delayed releases preserve successor', integrationTestOptions, async (t) => {
  const { pool, device, auth, request, claim } = await setup(t);
  const target = await device();
  const first = await auth();
  const second = await auth();
  const contenders = [first, second];
  const attempts = await Promise.all(contenders.map((user) => claim(target, user)));
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [200, 409]);
  const winningIndex = attempts.findIndex((attempt) => attempt.status === 200);
  const winner = contenders[winningIndex];
  const loser = contenders[1 - winningIndex];
  const initial = attempts[winningIndex].data.link;
  assert.equal(attempts[1 - winningIndex].error.code, 'DEVICE_IN_USE');
  assert.equal(initial.deviceId, target.device.id);
  assert.equal(initial.station, null);
  const retry = await claim(target, winner);
  assert.equal(retry.data.link.id, initial.id);
  assert.equal(retry.data.link.expiresAt, initial.expiresAt);
  const otherSession = await auth(winner.user.id);
  assert.equal((await claim(target, otherSession)).error.code, 'DEVICE_IN_USE');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 1);

  assert.equal((await request('/device-links/current', { method: 'DELETE', cookie: winner.cookie })).status, 400);
  assert.equal((await request(`/device-links/current?linkId=${initial.id}`, { method: 'DELETE', cookie: winner.cookie })).status, 204);
  const next = await claim(target, loser);
  assert.equal(next.status, 200);
  assert.notEqual(next.data.link.id, initial.id);
  assert.equal((await request(`/device-links/current?linkId=${initial.id}`, { method: 'DELETE', cookie: winner.cookie })).status, 204);
  const connection = await request('/device/connection', { cookie: target.cookie });
  assert.equal(connection.data.link.user.id, loser.user.id);
  assert.equal(connection.data.link.pointBalance, 5000);
  await pool.query('UPDATE users SET point_balance = 4321 WHERE id = $1', [loser.user.id]);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link.pointBalance, 4321);
  assert.equal((await request('/device-links/current', { cookie: loser.cookie })).data.link.id, next.data.link.id);
});

test('one user claiming different devices concurrently retains one active connection', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const targets = await Promise.all([device('First device'), device('Second device')]);
  const user = await auth();
  const attempts = await Promise.all(targets.map((target) => claim(target, user)));
  assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [200, 409]);
  assert.equal(attempts.find((attempt) => attempt.status === 409).error.code, 'ACTIVE_LINK_EXISTS');
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM device_link_sessions WHERE status = 'LINKED'")).rows[0].count, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 1);
  const current = await request('/device-links/current', { cookie: user.cookie });
  assert.equal(current.data.link.id, attempts.find((attempt) => attempt.status === 200).data.link.id);
});

test('expired TTL or auth immediately hides personal data and frees the same fixed QR', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const first = await auth();
  const second = await auth();
  const firstLink = (await claim(target, first)).data.link;
  await pool.query(`UPDATE device_link_sessions SET linked_at = now() - interval '2 hours',
    link_expires_at = now() - interval '1 hour' WHERE id = $1`, [firstLink.id]);
  const expired = await request('/device/connection', { cookie: target.cookie });
  assert.equal(expired.data.link, null);
  assert.ok(!JSON.stringify(expired.data).includes(first.user.nickname));
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 0);
  const secondLink = (await claim(target, second)).data.link;
  await pool.query(`UPDATE auth_sessions SET created_at = now() - interval '2 hours',
    expires_at = now() - interval '1 hour' WHERE id = $1`, [second.session.id]);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link, null);
  assert.equal((await pool.query('SELECT status FROM device_link_sessions WHERE id = $1', [secondLink.id])).rows[0].status, 'EXPIRED');
  assert.equal((await claim(target, first)).status, 200);
});

test('QR rotation preserves current link, rebind preserves device and public location, disable revokes access', integrationTestOptions, async (t) => {
  const { pool, device, auth, request, command, claim } = await setup(t);
  const target = await device();
  const user = await auth();
  const connected = (await claim(target, user)).data.link;
  const rotated = await command('rotate', '--id', target.device.id);
  assert.notEqual(rotated.qr.token, target.qr.token);
  assert.equal(rotated.qr.version, 2);
  assert.equal((await claim(target, user)).error.code, 'QR_REVOKED');
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link.id, connected.id);
  const corrected = await command('location', '--id', target.device.id, '--latitude', '35.1', '--longitude', '129.2');
  assert.equal(corrected.device.location.source, 'ADMIN');
  const registeredAt = (await pool.query('SELECT registered_at FROM devices WHERE id = $1', [target.device.id])).rows[0].registered_at.toISOString();
  const rebound = await command('rebind', '--id', target.device.id);
  assert.equal(rebound.qr.token, rotated.qr.token);
  assert.equal((await request('/device-auth/me', { cookie: target.cookie })).status, 401);
  assert.equal((await request('/device-links/current', { cookie: user.cookie })).data.link, null);
  const reregistered = await request('/device-auth/register', {
    method: 'POST', body: { enrollmentCode: rebound.enrollmentCode, location: { ...location, latitude: 0, longitude: 0 } },
  });
  assert.equal(reregistered.status, 201);
  assert.equal(reregistered.data.device.id, target.device.id);
  assert.equal(reregistered.data.device.location.latitude, 35.1);
  assert.equal(reregistered.data.device.location.source, 'ADMIN');
  assert.equal((await pool.query('SELECT registered_at FROM devices WHERE id = $1', [target.device.id])).rows[0].registered_at.toISOString(), registeredAt);
  assert.equal((await claim(rotated, user)).status, 200);
  await command('disable', '--id', target.device.id);
  assert.equal((await request('/device-auth/me', { cookie: reregistered.cookie })).status, 401);
  assert.equal((await claim(rotated, user)).error.code, 'DEVICE_UNAVAILABLE');
  assert.equal((await request('/devices')).data.items.length, 0);
  assert.equal((await request('/device-links/current', { cookie: user.cookie })).data.link, null);
});

test('logout racing claim cannot leave an active connection owned by a revoked auth session', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const user = await auth();
  const [attempt] = await Promise.all([
    claim(target, user),
    retryableTransaction(pool, (client) => revokeAuthSession(client, user.session.id)),
  ]);
  assert.ok([200, 401].includes(attempt.status));
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link, null);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM device_link_sessions WHERE status = 'LINKED'")).rows[0].count, 0);
});

test('public device pagination retains PostgreSQL timestamp precision without skipping entries', integrationTestOptions, async (t) => {
  const { pool, request } = await setup(t);
  await pool.query(`INSERT INTO devices (name, qr_token, registered_at, latitude, longitude,
      location_captured_at, location_updated_at, location_source, created_at)
    SELECT 'Device ' || n, 'pagination-qr-token-' || n, now(), 0, 0, now(), now(), 'DEVICE',
      timestamptz '2026-10-18 00:00:00+00' + n * interval '1 microsecond'
    FROM generate_series(1, 5) n`);
  const ids = new Set();
  let cursor;
  do {
    const page = await request(`/devices?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(page.status, 200);
    for (const item of page.data.items) {
      assert.ok(!ids.has(item.id));
      ids.add(item.id);
    }
    cursor = page.data.nextCursor;
  } while (cursor);
  assert.equal(ids.size, 5);
  assert.equal((await request('/devices?limit=51')).status, 400);
});

test('device and mobile share a repeatable discharge and bag-purchase service flow', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device('Service flow device');
  const user = await auth();
  const claimed = await claim(target, user);
  const link = claimed.data.link;
  assert.equal(claimed.data.service.state, 'CONNECTED_INTRO');
  assert.deepEqual(claimed.data.service.availableServices, ['DISCHARGE', 'BAG_PURCHASE']);

  const expireStep = () => pool.query(`UPDATE device_service_sessions
    SET next_transition_at = clock_timestamp() - interval '1 millisecond' WHERE link_id = $1`, [link.id]);
  const mobile = async () => (await request('/device-links/current', { cookie: user.cookie })).data;
  const machine = async () => (await request('/device/connection', { cookie: target.cookie })).data;
  const mobileAction = (service, action) => request('/device-links/current/service-action', {
    method: 'POST', cookie: user.cookie, body: { linkId: link.id, action, expectedVersion: service.version },
  });
  const deviceAction = (service, action) => request('/device/service-action', {
    method: 'POST', cookie: target.cookie, body: { action, expectedVersion: service.version },
  });

  await expireStep();
  let current = await mobile();
  assert.equal(current.service.state, 'SERVICE_SELECT');
  const selections = await Promise.all([
    mobileAction(current.service, 'SELECT_DISCHARGE'), deviceAction(current.service, 'SELECT_BAG_PURCHASE'),
  ]);
  assert.deepEqual(selections.map((item) => item.status).sort(), [200, 409]);
  current = await mobile();
  assert.ok(['DISCHARGE_LOAD', 'PURCHASE_READY'].includes(current.service.state));

  if (current.service.state === 'PURCHASE_READY') {
    await deviceAction(current.service, 'START_PAYMENT');
    await expireStep(); await machine();
    await expireStep(); current = await mobile();
    assert.equal(current.service.state, 'CONTINUE_PROMPT');
    current = (await mobileAction(current.service, 'CONTINUE')).data;
  }
  if (current.service.state === 'SERVICE_SELECT') current = (await mobileAction(current.service, 'SELECT_DISCHARGE')).data;
  assert.equal(current.service.state, 'DISCHARGE_LOAD');
  await expireStep();
  assert.equal((await machine()).link.service.state, 'DISCHARGE_WEIGHING');
  await expireStep();
  current = await mobile();
  assert.equal(current.service.state, 'DISCHARGE_RESULT');
  assert.equal(current.service.result.weightGrams, 350);
  assert.ok(current.service.result.awardedPoints >= 20 && current.service.result.awardedPoints <= 50);
  assert.equal(current.service.result.pointBalance, 5000 + current.service.result.awardedPoints);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM point_transactions WHERE type = 'DISCHARGE_REWARD'")).rows[0].count, 1);
  assert.equal((await mobile()).link.id, link.id);
  const legacy = await request('/device-links/current/discharge', { method: 'POST', cookie: user.cookie, body: { linkId: link.id } });
  assert.equal(legacy.error.code, 'SERVICE_ACTION_NOT_ALLOWED');
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM point_transactions WHERE type = 'DISCHARGE_REWARD'")).rows[0].count, 1);

  await expireStep(); current = await mobile();
  assert.equal(current.service.state, 'CONTINUE_PROMPT');
  current = (await mobileAction(current.service, 'CONTINUE')).data;
  current = (await mobileAction(current.service, 'SELECT_BAG_PURCHASE')).data;
  assert.equal(current.service.state, 'PURCHASE_READY');
  current = (await deviceAction(current.service, 'START_PAYMENT')).data;
  assert.equal(current.service.state, 'PURCHASE_PROCESSING');
  await expireStep();
  current = await mobile();
  assert.equal(current.service.state, 'PURCHASE_RESULT');
  assert.deepEqual(current.service.result, { type: 'BAG_PURCHASE', quantity: 1, amountWon: 1000, paymentMode: 'DEMO' });
  assert.equal((await request('/points', { cookie: user.cookie })).data.balance, 5000 +
    (await pool.query("SELECT amount FROM point_transactions WHERE type = 'DISCHARGE_REWARD'")).rows[0].amount);
  await expireStep(); current = await mobile();
  assert.equal(current.service.state, 'CONTINUE_PROMPT');
  const finished = await mobileAction(current.service, 'FINISH');
  assert.equal(finished.data.link, null);
  assert.equal(finished.data.service.state, 'RELEASING');
  assert.equal((await mobile()).link, null);
  assert.equal((await machine()).link, null);
});

test('discharge persists a reward between 20 and 50 points and releases the connection atomically', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const user = await auth();
  let balance = 5000;
  for (let index = 0; index < 5; index++) {
    const link = (await claim(target, user)).data.link;
    const result = await request('/device-links/current/discharge', {
      method: 'POST', cookie: user.cookie, body: { linkId: link.id },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.linkId, link.id);
    assert.ok(Number.isInteger(result.data.reward.amount));
    assert.ok(result.data.reward.amount >= 20 && result.data.reward.amount <= 50);
    balance += result.data.reward.amount;
    assert.equal(result.data.pointBalance, balance);
    const ledger = (await pool.query('SELECT * FROM point_transactions WHERE id = $1', [result.data.reward.transactionId])).rows[0];
    assert.equal(ledger.type, 'DISCHARGE_REWARD');
    assert.equal(ledger.amount, result.data.reward.amount);
    assert.equal(ledger.balance_after, balance);
    assert.equal(ledger.event_key, `device-discharge:${link.id}`);
    assert.equal((await request('/device-links/current', { cookie: user.cookie })).data.link, null);
    assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link, null);
    assert.equal((await pool.query('SELECT status FROM device_link_sessions WHERE id = $1', [link.id])).rows[0].status, 'RELEASED');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies')).rows[0].count, 0);
  }
  assert.equal((await request('/points', { cookie: user.cookie })).data.balance, balance);
  const history = await request('/point-transactions?type=earn', { cookie: user.cookie });
  assert.equal(history.data.items.length, 5);
  assert.ok(history.data.items.every((item) => item.type === 'DISCHARGE_REWARD' && item.title === '배출 보상 포인트'));
});

test('concurrent discharge retries grant once and a delayed retry preserves a later connection', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const user = await auth();
  const link = (await claim(target, user)).data.link;
  const discharge = () => request('/device-links/current/discharge', {
    method: 'POST', cookie: user.cookie, body: { linkId: link.id },
  });
  const attempts = await Promise.all(Array.from({ length: 6 }, discharge));
  assert.ok(attempts.every((result) => result.status === 200));
  for (const result of attempts) assert.deepEqual(result.data, attempts[0].data);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM point_transactions WHERE type = 'DISCHARGE_REWARD'")).rows[0].count, 1);
  const next = (await claim(target, user)).data.link;
  await pool.query('UPDATE users SET point_balance = point_balance + 7 WHERE id = $1', [user.user.id]);
  const retry = await discharge();
  assert.deepEqual(retry.data.reward, attempts[0].data.reward);
  assert.equal(retry.data.pointBalance, attempts[0].data.pointBalance + 7);
  assert.equal((await request('/device-links/current', { cookie: user.cookie })).data.link.id, next.id);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link.id, next.id);
});

test('discharge rejects another user or session, expired and released links without granting points', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const owner = await auth();
  const outsider = await auth();
  const otherSession = await auth(owner.user.id);
  const link = (await claim(target, owner)).data.link;
  const discharge = (cookie, linkId = link.id) => request('/device-links/current/discharge', {
    method: 'POST', cookie, body: { linkId },
  });
  assert.equal((await discharge()).status, 401);
  assert.equal((await discharge(owner.cookie, 'invalid')).error.code, 'INVALID_INPUT');
  for (const cookie of [outsider.cookie, otherSession.cookie]) {
    const result = await discharge(cookie);
    assert.equal(result.status, 409);
    assert.equal(result.error.code, 'DEVICE_LINK_NOT_ACTIVE');
  }
  await pool.query(`UPDATE device_link_sessions SET linked_at = now() - interval '2 hours',
    link_expires_at = now() - interval '1 hour' WHERE id = $1`, [link.id]);
  assert.equal((await discharge(owner.cookie)).error.code, 'DEVICE_LINK_NOT_ACTIVE');
  const next = (await claim(target, owner)).data.link;
  await request(`/device-links/current?linkId=${next.id}`, { method: 'DELETE', cookie: owner.cookie });
  assert.equal((await discharge(owner.cookie, next.id)).error.code, 'DEVICE_LINK_NOT_ACTIVE');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 0);
  assert.equal((await pool.query('SELECT point_balance FROM users WHERE id = $1', [owner.user.id])).rows[0].point_balance, 5000);

  const valid = (await claim(target, owner)).data.link;
  const granted = await discharge(owner.cookie, valid.id);
  assert.equal(granted.status, 200);
  assert.equal((await discharge(otherSession.cookie, valid.id)).error.code, 'DEVICE_LINK_NOT_ACTIVE');
  assert.equal((await discharge(outsider.cookie, valid.id)).error.code, 'DEVICE_LINK_NOT_ACTIVE');
  await retryableTransaction(pool, (client) => revokeAuthSession(client, owner.session.id));
  assert.equal((await discharge(owner.cookie, valid.id)).status, 401);
});

test('a discharge ledger failure rolls back both the balance change and connection release', integrationTestOptions, async (t) => {
  const { pool, device, auth, claim, request } = await setup(t);
  const target = await device();
  const user = await auth();
  const link = (await claim(target, user)).data.link;
  await pool.query(`CREATE FUNCTION reject_discharge() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected ledger failure'; END; $$;
    CREATE TRIGGER reject_discharge BEFORE INSERT ON point_transactions
    FOR EACH ROW WHEN (NEW.type = 'DISCHARGE_REWARD') EXECUTE FUNCTION reject_discharge()`);
  const result = await request('/device-links/current/discharge', {
    method: 'POST', cookie: user.cookie, body: { linkId: link.id },
  });
  assert.equal(result.status, 500);
  assert.equal((await pool.query('SELECT point_balance FROM users WHERE id = $1', [user.user.id])).rows[0].point_balance, 5000);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM point_transactions')).rows[0].count, 0);
  assert.equal((await request('/device-links/current', { cookie: user.cookie })).data.link.id, link.id);
  assert.equal((await request('/device/connection', { cookie: target.cookie })).data.link.id, link.id);
});
