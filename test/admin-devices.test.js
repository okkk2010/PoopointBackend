import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createApiConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { hashToken, newToken } from '../src/lib/security.js';
import { validateDevicePatch } from '../src/services/device-management.js';
import { integrationTestOptions, isolatedDatabase } from './helpers/database.js';

const location = { latitude: 37.5665, longitude: 126.978, accuracyMeters: 10, capturedAt: '2026-10-18T01:02:03.000Z' };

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
  async function admin(role) {
    const row = (await pool.query(`INSERT INTO admin_accounts (username, password_hash, role)
      VALUES ($1, 'test-only-password-hash', $2) RETURNING *`, [`test-${role}`, role])).rows[0];
    const token = newToken();
    await pool.query(`INSERT INTO admin_sessions (admin_id, token_hash, expires_at)
      VALUES ($1, $2, now() + interval '1 day')`, [row.id, hashToken(token)]);
    return `${config.adminCookieName}=${token}`;
  }
  const owner = await admin('OWNER');
  const viewer = await admin('VIEWER');
  async function request(path, { method = 'GET', body, cookie = owner, key } = {}) {
    const response = await fetch(`${base}${path}`, {
      method, headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}), ...(key ? { 'Idempotency-Key': key } : {}),
      }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, ...(text ? JSON.parse(text) : {}),
      cookie: response.headers.get('set-cookie')?.split(';')[0], headers: response.headers };
  }
  async function makeDevice(name = '관리 기기') {
    const created = await request('/admin/devices', { method: 'POST', body: { name, stationId: null }, key: randomUUID() });
    assert.equal(created.status, 201);
    return created.data.device;
  }
  const getDevice = async (id) => (await request(`/admin/devices/${id}`)).data;
  const mutate = (id, suffix, device, extra = {}, key = randomUUID()) => request(`/admin/devices/${id}${suffix}`, {
    method: suffix ? 'POST' : 'PATCH', key,
    body: { expectedUpdatedAt: device.updatedAt, reason: '운영 관리 테스트', ...extra },
  });
  async function register(device) {
    const issued = await mutate(device.id, '/enrollment-codes', device);
    assert.equal(issued.status, 200);
    const registered = await request('/device-auth/register', {
      method: 'POST', body: { enrollmentCode: issued.data.enrollmentCode, location }, cookie: null,
    });
    assert.equal(registered.status, 201);
    return registered.cookie;
  }
  return { pool, config, request, makeDevice, getDevice, mutate, register, viewer };
}

test('manual device input accepts zero coordinates and explicit unknown accuracy', () => {
  assert.deepEqual(validateDevicePatch({ location: { ...location, latitude: 0, longitude: 0, accuracyMeters: null } }).location,
    { ...location, latitude: 0, longitude: 0, accuracyMeters: null });
  for (const input of [{ name: '' }, { status: 'DELETED' }, { isMapVisible: 'false' }, { stationId: 'unknown' },
    { location: { ...location, latitude: 91 } }, { location: null }]) assert.throws(() => validateDevicePatch(input));
});

test('administrator device endpoints require independent authentication and granular permissions', integrationTestOptions, async (t) => {
  const { pool, config, request, makeDevice, viewer } = await setup(t);
  const device = await makeDevice();
  assert.equal((await request('/admin/devices', { cookie: null })).status, 401);
  const token = newToken();
  const user = (await pool.query("INSERT INTO users (nickname, nickname_key) VALUES ('관리테스트', '관리테스트') RETURNING id")).rows[0];
  await pool.query("INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')", [user.id, hashToken(token)]);
  assert.equal((await request('/admin/devices', { cookie: `${config.userCookieName}=${token}` })).status, 401);
  const list = await request('/admin/devices', { cookie: viewer });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal(list.data.items[0].id, device.id);
  assert.equal((await request('/admin/devices', { method: 'POST', cookie: viewer, key: randomUUID(), body: { name: '금지 기기' } })).status, 403);
  assert.equal((await request(`/admin/devices/${device.id}/qr`, { method: 'POST', cookie: viewer })).status, 403);
  assert.equal((await request(`/admin/devices/${device.id}`, { method: 'PATCH', cookie: viewer, body: {} })).status, 403);
});

test('device administration persists repeatable requests, versions, QR rotation and safe registration recovery', integrationTestOptions, async (t) => {
  const { pool, config, request, makeDevice, getDevice, mutate, register } = await setup(t);
  const createKey = randomUUID();
  const createBody = { name: '서울 기기', stationId: null, isMapVisible: true };
  const [created, repeated] = await Promise.all([
    request('/admin/devices', { method: 'POST', key: createKey, body: createBody }),
    request('/admin/devices', { method: 'POST', key: createKey, body: createBody }),
  ]);
  assert.equal(created.status, 201);
  assert.deepEqual(repeated.data, created.data);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM devices')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM device_enrollments')).rows[0].n, 0);
  assert.equal((await request('/admin/devices', { method: 'POST', body: createBody })).error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal((await request('/admin/devices', { method: 'POST', key: createKey, body: { name: '다른 기기' } })).error.code, 'IDEMPOTENCY_CONFLICT');
  let device = created.data.device;
  const deviceCookie = await register(device);
  device = await getDevice(device.id);
  assert.equal(device.hasCredential, true);
  assert.ok(device.registeredAt);
  const qr = await request(`/admin/devices/${device.id}/qr`, { method: 'POST' });
  const qrAgain = await request(`/admin/devices/${device.id}/qr`, { method: 'POST' });
  assert.deepEqual(qr.data, qrAgain.data);
  assert.equal((await getDevice(device.id)).updatedAt, device.updatedAt);

  const userToken = newToken();
  const user = (await pool.query("INSERT INTO users (nickname, nickname_key) VALUES ('기기사용자', '기기사용자') RETURNING id")).rows[0];
  await pool.query("INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')", [user.id, hashToken(userToken)]);
  const claim = await request('/device-links/claim', { method: 'POST', cookie: `${config.userCookieName}=${userToken}`, body: { token: qr.data.token } });
  assert.equal(claim.status, 200);
  device = await getDevice(device.id);
  assert.equal(device.currentLink.userId, user.id);

  const hidden = await mutate(device.id, '', device, { isMapVisible: false });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.data.currentLink.id, device.currentLink.id);
  assert.equal(hidden.data.hasCredential, true);
  assert.equal((await request('/devices')).data.items.length, 0);
  assert.equal((await mutate(device.id, '', device, { name: '오래된 변경' })).error.code, 'VERSION_CONFLICT');
  device = hidden.data;
  const moved = await mutate(device.id, '', device, { location: { ...location, latitude: 0, longitude: 0, accuracyMeters: null } });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.location.latitude, 0);
  assert.equal(moved.data.location.source, 'ADMIN');
  assert.equal(moved.data.currentLink.id, device.currentLink.id);
  device = moved.data;

  const rotateKey = randomUUID();
  const rotated = await mutate(device.id, '/qr/rotate', device, {}, rotateKey);
  const rotateRepeat = await mutate(device.id, '/qr/rotate', device, {}, rotateKey);
  assert.equal(rotated.status, 200);
  assert.deepEqual(rotateRepeat.data, rotated.data);
  assert.equal(rotated.data.version, 2);
  assert.notEqual(rotated.data.token, qr.data.token);
  const oldClaim = await request('/device-links/claim', { method: 'POST', cookie: `${config.userCookieName}=${userToken}`, body: { token: qr.data.token } });
  assert.equal(oldClaim.error.code, 'QR_REVOKED');
  device = await getDevice(device.id);
  assert.equal(device.currentLink.id, moved.data.currentLink.id);
  const enrollmentConflict = await mutate(device.id, '/enrollment-codes', device);
  assert.equal(enrollmentConflict.error.code, 'DEVICE_ALREADY_REGISTERED');

  const rebindKey = randomUUID();
  const rebound = await mutate(device.id, '/rebind', device, {}, rebindKey);
  assert.equal(rebound.status, 200);
  assert.equal(rebound.data.device.currentLink, null);
  assert.equal(rebound.data.device.hasCredential, false);
  assert.deepEqual(rebound.data.device.location, device.location);
  assert.equal(rebound.data.device.qrVersion, device.qrVersion);
  const reboundReplay = (await mutate(device.id, '/rebind', device, {}, rebindKey)).data;
  assert.equal(reboundReplay.enrollmentCode, undefined);
  assert.equal(reboundReplay.enrollmentCodeUnavailable, true);
  assert.equal(reboundReplay.enrollmentExpiresAt, rebound.data.enrollmentExpiresAt);
  assert.deepEqual(reboundReplay.device, rebound.data.device);
  const cachedResponses = (await pool.query('SELECT response_body FROM admin_idempotency_records')).rows;
  assert.equal(JSON.stringify(cachedResponses).includes(rebound.data.enrollmentCode), false);
  assert.equal((await request('/device-auth/me', { cookie: deviceCookie })).status, 401);
  const registerAgain = await request('/device-auth/register', { method: 'POST', cookie: null,
    body: { enrollmentCode: rebound.data.enrollmentCode, location } });
  assert.equal(registerAgain.status, 201);
  device = await getDevice(device.id);
  assert.equal(device.location.latitude, 0);
  const newClaim = await request('/device-links/claim', { method: 'POST', cookie: `${config.userCookieName}=${userToken}`, body: { token: rotated.data.token } });
  assert.equal(newClaim.status, 200);
  device = await getDevice(device.id);
  const disabled = await mutate(device.id, '', device, { status: 'DISABLED' });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.data.currentLink, null);
  assert.equal(disabled.data.hasCredential, false);
  assert.equal((await request('/device-auth/me', { cookie: registerAgain.cookie })).status, 401);
  assert.equal((await mutate(device.id, '/enrollment-codes', disabled.data)).status, 409);
  const active = await mutate(device.id, '', disabled.data, { status: 'ACTIVE' });
  assert.equal(active.data.hasCredential, false);

  const logs = (await request(`/admin/devices/${device.id}/access-logs?eventType=DEVICE_RELEASE&limit=1`)).data;
  assert.equal(logs.items.length, 1);
  assert.ok(logs.nextCursor);
  assert.equal(logs.items[0].resultCode, 'DEVICE_DISABLED');
  const next = (await request(`/admin/devices/${device.id}/access-logs?eventType=DEVICE_RELEASE&limit=1&cursor=${logs.nextCursor}`)).data;
  assert.equal(next.items[0].resultCode, 'DEVICE_REBOUND');
  const audit = (await pool.query("SELECT action, changes, correlation_id FROM admin_audit_logs WHERE target_type = 'DEVICE'")).rows;
  assert.equal(logs.items[0].correlationId, audit.find((row) => row.changes.status?.after === 'DISABLED').correlation_id);
  assert.equal(next.items[0].correlationId, audit.find((row) => row.action === 'DEVICE_REBIND').correlation_id);
  const auditText = JSON.stringify(audit);
  for (const secret of [qr.data.token, rotated.data.token, rebound.data.enrollmentCode]) assert.equal(auditText.includes(secret), false);
  await makeDevice('부산 예약 기기');
  const filtered = await request('/admin/devices?q=부산&registration=reserved&status=ACTIVE&isMapVisible=true');
  assert.equal(filtered.data.items.length, 1);
  assert.equal(filtered.data.items[0].name, '부산 예약 기기');
});
