import { Router } from 'express';
import { randomInt } from 'node:crypto';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import { authenticateUser } from '../lib/auth.js';
import { retryableTransaction } from '../lib/db.js';
import { hashToken, newToken, readCookie, setSessionCookie, uuid } from '../lib/security.js';
import { parsePage, pageRows } from '../lib/pagination.js';
import { lockLinkScope, reconcileLinks, requireCurrentAuth, endLinks, userLinkDto } from '../services/links.js';
import { recordActivity, recordFailedActivity } from '../services/activity.js';
import { ensureService, performServiceAction, serviceDto } from '../services/device-services.js';

export function validateLocation(value) {
  if (value === undefined || value === null) {
    throw new ApiError(400, 'DEVICE_LOCATION_REQUIRED', '기기의 현재 위치가 필요해요.');
  }
  const validTime = typeof value.capturedAt === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value.capturedAt)
    && Number.isFinite(Date.parse(value.capturedAt))
    && Number(value.capturedAt.slice(0, 4)) >= 1
    && new Date(value.capturedAt).toISOString().slice(0, 19) === value.capturedAt.slice(0, 19);
  if (typeof value !== 'object' || Array.isArray(value)
      || typeof value.latitude !== 'number' || !Number.isFinite(value.latitude) || Math.abs(value.latitude) > 90
      || typeof value.longitude !== 'number' || !Number.isFinite(value.longitude) || Math.abs(value.longitude) > 180
      || (value.accuracyMeters !== undefined
        && (typeof value.accuracyMeters !== 'number' || !Number.isFinite(value.accuracyMeters) || value.accuracyMeters < 0))
      || !validTime) {
    throw new ApiError(400, 'DEVICE_LOCATION_INVALID', '올바른 기기 위치와 취득 시각을 보내 주세요.');
  }
  return { ...value, accuracyMeters: value.accuracyMeters ?? null };
}

export function deviceDto(device, { publicView = false } = {}) {
  const data = {
    id: device.id,
    stationId: device.station_id,
    name: device.name,
    status: device.status,
    supportsBagPurchase: device.supports_bag_purchase,
    location: device.latitude === null ? null : {
      latitude: device.latitude,
      longitude: device.longitude,
      accuracyMeters: device.location_accuracy_meters,
      capturedAt: device.location_captured_at,
      updatedAt: device.location_updated_at,
      source: device.location_source,
    },
  };
  if (!publicView) data.isMapVisible = device.is_map_visible;
  return data;
}

function qrDto(device, config) {
  const url = new URL('/connect', config.publicAppOrigin);
  url.searchParams.set('token', device.qr_token);
  return { token: device.qr_token, url: url.toString() };
}

function publicCondition(alias = 'd') {
  return `${alias}.registered_at IS NOT NULL AND ${alias}.status = 'ACTIVE'
    AND ${alias}.is_map_visible AND ${alias}.latitude BETWEEN -90 AND 90
    AND ${alias}.longitude BETWEEN -180 AND 180`;
}

async function authenticateDevice(pool, request, config) {
  const token = readCookie(request, config.deviceCookieName);
  if (!token) throw new ApiError(401, 'DEVICE_UNAUTHENTICATED', '기기 등록이 필요해요.');
  const credential = (await pool.query(`SELECT c.id AS credential_id, d.* FROM device_credentials c
    JOIN devices d ON d.id = c.device_id
    WHERE c.token_hash = $1 AND c.revoked_at IS NULL AND c.expires_at > clock_timestamp()`, [hashToken(token)])).rows[0];
  if (!credential) throw new ApiError(401, 'DEVICE_UNAUTHENTICATED', '기기 인증이 만료되었어요. 운영자에게 재등록을 요청해 주세요.');
  if (credential.status !== 'ACTIVE') throw new ApiError(403, 'DEVICE_DISABLED', '사용 중지된 기기예요.');
  return credential;
}

export function createDevicesRouter({ pool, config }) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/device-auth/register', asyncHandler(async (request, response) => {
    const location = validateLocation(request.body?.location);
    const code = request.body?.enrollmentCode;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{12,128}$/.test(code.trim())) {
      throw new ApiError(400, 'ENROLLMENT_INVALID', '올바른 등록 코드를 입력해 주세요.');
    }
    const deviceInfo = request.body?.deviceInfo;
    if (deviceInfo !== undefined && (deviceInfo === null || typeof deviceInfo !== 'object' || Array.isArray(deviceInfo))) {
      throw new ApiError(400, 'INVALID_INPUT', '기기 정보는 객체로 보내 주세요.');
    }
    const token = newToken();
    const device = await retryableTransaction(pool, async (client) => {
      const enrollment = (await client.query('SELECT id, device_id FROM device_enrollments WHERE code_hash = $1', [hashToken(code.trim())])).rows[0];
      if (!enrollment) throw new ApiError(400, 'ENROLLMENT_INVALID', '등록 코드를 확인해 주세요.');
      const currentDevice = (await client.query('SELECT * FROM devices WHERE id = $1 FOR UPDATE', [enrollment.device_id])).rows[0];
      const currentCode = (await client.query(`SELECT *, expires_at <= clock_timestamp() AS expired
        FROM device_enrollments WHERE id = $1 FOR UPDATE`, [enrollment.id])).rows[0];
      if (currentCode.used_at) throw new ApiError(409, 'ENROLLMENT_ALREADY_USED', '이미 사용한 등록 코드예요.');
      if (currentCode.expired) throw new ApiError(410, 'ENROLLMENT_EXPIRED', '등록 코드가 만료되었어요.');
      if (currentDevice.status !== 'ACTIVE') throw new ApiError(409, 'DEVICE_UNAVAILABLE', '등록할 수 없는 기기예요.');
      const credential = (await client.query(`SELECT id FROM device_credentials
        WHERE device_id = $1 AND revoked_at IS NULL FOR UPDATE`, [currentDevice.id])).rows[0];
      if (credential) throw new ApiError(409, 'DEVICE_ALREADY_REGISTERED', '운영자 재바인딩이 필요한 기기예요.');
      const saved = (await client.query(`UPDATE devices SET
        latitude = CASE WHEN registered_at IS NULL THEN $2 ELSE latitude END,
        longitude = CASE WHEN registered_at IS NULL THEN $3 ELSE longitude END,
        location_accuracy_meters = CASE WHEN registered_at IS NULL THEN $4 ELSE location_accuracy_meters END,
        location_captured_at = CASE WHEN registered_at IS NULL THEN $5 ELSE location_captured_at END,
        location_updated_at = CASE WHEN registered_at IS NULL THEN clock_timestamp() ELSE location_updated_at END,
        location_source = CASE WHEN registered_at IS NULL THEN 'DEVICE' ELSE location_source END,
        registered_at = COALESCE(registered_at, clock_timestamp()),
        updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
        WHERE id = $1 RETURNING *`, [currentDevice.id, location.latitude, location.longitude, location.accuracyMeters, location.capturedAt])).rows[0];
      await client.query(`INSERT INTO device_credentials (device_id, token_hash, expires_at, device_info)
        VALUES ($1, $2, clock_timestamp() + ($3 * interval '1 millisecond'), $4)`,
      [saved.id, hashToken(token), config.deviceSessionMs, deviceInfo ?? null]);
      await client.query('UPDATE device_enrollments SET used_at = clock_timestamp() WHERE id = $1', [enrollment.id]);
      await client.query(`UPDATE device_enrollments SET expires_at = GREATEST(created_at, clock_timestamp())
        WHERE device_id = $1 AND id <> $2 AND used_at IS NULL AND expires_at > clock_timestamp()`, [saved.id, enrollment.id]);
      return saved;
    });
    setSessionCookie(response, config.deviceCookieName, token, { maxAgeMs: config.deviceSessionMs, path: '/api', secure: config.cookieSecure });
    json(response, { device: deviceDto(device), qr: qrDto(device, config) }, 201);
  }));

  router.get('/device-auth/me', asyncHandler(async (request, response) => {
    const device = await authenticateDevice(pool, request, config);
    json(response, { device: deviceDto(device), qr: qrDto(device, config) });
  }));

  router.get('/device/connection', asyncHandler(async (request, response) => {
    const credential = await authenticateDevice(pool, request, config);
    const result = await retryableTransaction(pool, async (client) => {
      const scope = await lockLinkScope(client, { deviceIds: [credential.id] });
      const device = scope.devices.find((row) => row.id === credential.id);
      // Rebinding or disabling may have happened after the initial cookie lookup.
      const validCredential = (await client.query(`SELECT id FROM device_credentials
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`, [credential.credential_id])).rows[0];
      if (!validCredential) throw new ApiError(401, 'DEVICE_UNAUTHENTICATED', '기기 인증이 만료되었어요.');
      if (device.status !== 'ACTIVE') throw new ApiError(403, 'DEVICE_DISABLED', '사용 중지된 기기예요.');
      const links = await reconcileLinks(client, scope.deviceIds);
      const link = links.find((row) => row.device_id === device.id);
      if (!link) return { device: deviceDto(device), link: null };
      const user = (await client.query('SELECT id, nickname, point_balance FROM users WHERE id = $1', [link.user_id])).rows[0];
      const service = await ensureService(client, link, config);
      return { device: deviceDto(device), link: {
        id: link.id, status: 'LINKED', linkedAt: link.linked_at, expiresAt: link.link_expires_at,
        user: { id: user.id, nickname: user.nickname }, pointBalance: user.point_balance,
        service: await serviceDto(client, service, device),
      } };
    });
    json(response, result);
  }));

  router.get('/devices', asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const rows = (await pool.query(`SELECT d.*, d.created_at::text AS cursor_created_at FROM devices d WHERE ${publicCondition()}
      ${cursor ? 'AND (d.created_at, d.id) < ($2::timestamptz, $3::uuid)' : ''}
      ORDER BY d.created_at DESC, d.id DESC LIMIT $1`,
    cursor ? [limit + 1, cursor.createdAt, cursor.id] : [limit + 1])).rows;
    json(response, pageRows(rows, limit, (row) => deviceDto(row, { publicView: true })));
  }));

  router.get('/devices/:id', asyncHandler(async (request, response) => {
    if (!uuid(request.params.id)) throw new ApiError(404, 'NOT_FOUND', '기기를 찾을 수 없어요.');
    const device = (await pool.query(`SELECT d.* FROM devices d WHERE d.id = $1 AND ${publicCondition()}`, [request.params.id])).rows[0];
    if (!device) throw new ApiError(404, 'NOT_FOUND', '기기를 찾을 수 없어요.');
    json(response, deviceDto(device, { publicView: true }));
  }));

  router.post('/device-links/claim', asyncHandler(async (request, response) => {
    let auth;
    let identifiedDeviceId = null;
    let result;
    try {
      auth = await authenticateUser(pool, request, { config });
      const token = request.body?.token;
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
        throw new ApiError(400, 'QR_INVALID', '올바른 기기 QR을 스캔해 주세요.');
      }
      result = await retryableTransaction(pool, async (client) => {
        identifiedDeviceId = null;
        const target = (await client.query('SELECT id FROM devices WHERE qr_token = $1', [token])).rows[0];
        if (!target) {
          const revoked = (await client.query('SELECT 1 FROM device_qr_revocations WHERE token_hash = $1', [hashToken(token)])).rowCount;
          throw new ApiError(revoked ? 410 : 400, revoked ? 'QR_REVOKED' : 'QR_INVALID', revoked ? '교체된 QR이에요. 현재 QR을 스캔해 주세요.' : '올바른 기기 QR을 스캔해 주세요.');
        }
        identifiedDeviceId = target.id;
        const scope = await lockLinkScope(client, { deviceIds: [target.id], userIds: [auth.userId] });
        const device = scope.devices.find((row) => row.id === target.id);
        if (device.qr_token !== token) throw new ApiError(410, 'QR_REVOKED', '교체된 QR이에요. 현재 QR을 스캔해 주세요.');
        if (device.status !== 'ACTIVE' || !device.registered_at) throw new ApiError(409, 'DEVICE_UNAVAILABLE', '현재 사용할 수 없는 기기예요.');
        await requireCurrentAuth(client, auth);
        const active = await reconcileLinks(client, scope.deviceIds);
        let link = active.find((row) => row.device_id === device.id);
        if (link && link.auth_session_id !== auth.id) throw new ApiError(409, 'DEVICE_IN_USE', '다른 연결이 사용 중이에요.');
        if (!link && active.some((row) => row.user_id === auth.userId)) throw new ApiError(409, 'ACTIVE_LINK_EXISTS', '기존 기기 연결을 먼저 해제해 주세요.');
        if (!link) {
          link = (await client.query(`INSERT INTO device_link_sessions (device_id, user_id, auth_session_id, link_expires_at)
            VALUES ($1, $2, $3, clock_timestamp() + ($4 * interval '1 millisecond')) RETURNING *, linked_at::text AS activity_occurred_at`,
          [device.id, auth.userId, auth.id, config.linkMs])).rows[0];
          await client.query('INSERT INTO device_occupancies (device_id, active_link_id) VALUES ($1, $2)', [device.id, link.id]);
          await client.query(`UPDATE users SET last_device_access_at = (SELECT linked_at FROM device_link_sessions WHERE id = $2),
            updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
            WHERE id = $1`, [auth.userId, link.id]);
          await recordActivity(client, { userId: auth.userId, eventType: 'DEVICE_CLAIM',
            occurredAt: link.activity_occurred_at, deviceId: device.id, linkId: link.id });
        }
        const user = (await client.query('SELECT id, nickname, point_balance FROM users WHERE id = $1', [auth.userId])).rows[0];
        const service = await ensureService(client, link, config);
        return { link: await userLinkDto(client, link), service: await serviceDto(client, service, device),
          user: { id: user.id, nickname: user.nickname }, pointBalance: user.point_balance };
      });
    } catch (error) {
      await recordFailedActivity(pool, { userId: auth?.userId, deviceId: identifiedDeviceId, eventType: 'DEVICE_CLAIM' }, error);
      throw error;
    }
    json(response, result);
  }));

  router.get('/device-links/current', asyncHandler(async (request, response) => {
    const auth = await authenticateUser(pool, request, { config });
    const result = await retryableTransaction(pool, async (client) => {
      const scope = await lockLinkScope(client, { userIds: [auth.userId] });
      await requireCurrentAuth(client, auth);
      const active = await reconcileLinks(client, scope.deviceIds);
      const link = active.find((row) => row.auth_session_id === auth.id);
      if (!link) return { link: null, service: null };
      const device = scope.devices.find((row) => row.id === link.device_id);
      const service = await ensureService(client, link, config);
      return { link: await userLinkDto(client, link), service: await serviceDto(client, service, device) };
    });
    json(response, result);
  }));

  router.post('/device-links/current/service-action', asyncHandler(async (request, response) => {
    const auth = await authenticateUser(pool, request, { config });
    if (!uuid(request.body?.linkId)) throw new ApiError(400, 'INVALID_INPUT', '연결 ID를 확인해 주세요.');
    const linkId = request.body.linkId.toLowerCase();
    const result = await retryableTransaction(pool, async (client) => {
      const target = (await client.query(`SELECT device_id, user_id, auth_session_id FROM device_link_sessions
        WHERE id = $1`, [linkId])).rows[0];
      if (!target || target.user_id !== auth.userId || target.auth_session_id !== auth.id) {
        throw new ApiError(409, 'DEVICE_LINK_NOT_ACTIVE', '유효한 디바이스 연결을 다시 확인해 주세요.');
      }
      const scope = await lockLinkScope(client, { deviceIds: [target.device_id], userIds: [auth.userId] });
      await requireCurrentAuth(client, auth);
      const active = await reconcileLinks(client, scope.deviceIds);
      const link = active.find((row) => row.id === linkId && row.auth_session_id === auth.id);
      if (!link) throw new ApiError(409, 'DEVICE_LINK_NOT_ACTIVE', '유효한 디바이스 연결을 다시 확인해 주세요.');
      const device = scope.devices.find((row) => row.id === link.device_id);
      const service = await performServiceAction(client, {
        link, device, action: request.body?.action, expectedVersion: request.body?.expectedVersion, config,
      });
      return { link: service.state === 'RELEASING' ? null : await userLinkDto(client, link),
        service: await serviceDto(client, service, device) };
    });
    json(response, result);
  }));

  router.post('/device/service-action', asyncHandler(async (request, response) => {
    const credential = await authenticateDevice(pool, request, config);
    const result = await retryableTransaction(pool, async (client) => {
      const scope = await lockLinkScope(client, { deviceIds: [credential.id] });
      const device = scope.devices.find((row) => row.id === credential.id);
      const validCredential = (await client.query(`SELECT id FROM device_credentials
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`, [credential.credential_id])).rows[0];
      if (!validCredential) throw new ApiError(401, 'DEVICE_UNAUTHENTICATED', '기기 인증이 만료되었어요.');
      if (device.status !== 'ACTIVE') throw new ApiError(403, 'DEVICE_DISABLED', '사용 중지된 기기예요.');
      const active = await reconcileLinks(client, scope.deviceIds);
      const link = active.find((row) => row.device_id === device.id);
      if (!link) throw new ApiError(409, 'DEVICE_LINK_NOT_ACTIVE', '현재 연결된 사용자가 없어요.');
      const service = await performServiceAction(client, {
        link, device, action: request.body?.action, expectedVersion: request.body?.expectedVersion, config,
      });
      return { service: await serviceDto(client, service, device) };
    });
    json(response, result);
  }));

  router.post('/device-links/current/discharge', asyncHandler(async (request, response) => {
    const auth = await authenticateUser(pool, request, { config });
    if (!uuid(request.body?.linkId)) throw new ApiError(400, 'INVALID_INPUT', '배출할 연결 ID가 필요해요.');
    const linkId = request.body.linkId.toLowerCase();
    const result = await retryableTransaction(pool, async (client) => {
      const target = (await client.query(`SELECT device_id, user_id, auth_session_id
        FROM device_link_sessions WHERE id = $1`, [linkId])).rows[0];
      const inactive = () => new ApiError(409, 'DEVICE_LINK_NOT_ACTIVE', '유효한 디바이스 연결을 다시 확인해 주세요.');
      if (!target || target.user_id !== auth.userId || target.auth_session_id !== auth.id) throw inactive();
      // The original device remains part of the lock scope after a successful
      // discharge, so simultaneous retries serialize with claims and releases.
      const scope = await lockLinkScope(client, { deviceIds: [target.device_id], userIds: [auth.userId] });
      await requireCurrentAuth(client, auth);
      const eventKey = `device-discharge:${linkId}`;
      const serviceOperation = (await client.query(`SELECT 1 FROM device_service_operations o
        JOIN device_service_sessions s ON s.id = o.service_session_id
        WHERE s.link_id = $1 LIMIT 1`, [linkId])).rowCount;
      if (serviceOperation) throw new ApiError(409, 'SERVICE_ACTION_NOT_ALLOWED', '진행 중인 서비스 화면에서 배출을 완료해 주세요.');
      const existing = (await client.query(`SELECT id, amount FROM point_transactions
        WHERE event_key = $1 AND user_id = $2 AND type = 'DISCHARGE_REWARD'`, [eventKey, auth.userId])).rows[0];
      if (existing) {
        const user = (await client.query('SELECT point_balance FROM users WHERE id = $1', [auth.userId])).rows[0];
        return { reward: { amount: existing.amount, transactionId: existing.id }, pointBalance: user.point_balance, linkId };
      }
      const active = await reconcileLinks(client, scope.deviceIds);
      const link = active.find((row) => row.id === linkId && row.auth_session_id === auth.id);
      if (!link) throw inactive();
      const amount = randomInt(20, 51);
      const user = (await client.query(`UPDATE users SET point_balance = point_balance + $2,
        updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
        WHERE id = $1 RETURNING point_balance`, [auth.userId, amount])).rows[0];
      const transaction = (await client.query(`INSERT INTO point_transactions
        (user_id, type, amount, balance_after, description, event_key)
        VALUES ($1, 'DISCHARGE_REWARD', $2, $3, '배출 보상 포인트', $4) RETURNING id`,
      [auth.userId, amount, user.point_balance, eventKey])).rows[0];
      await endLinks(client, [link], 'RELEASED', 'DISCHARGE');
      return { reward: { amount, transactionId: transaction.id }, pointBalance: user.point_balance, linkId };
    });
    json(response, result);
  }));

  router.delete('/device-links/current', asyncHandler(async (request, response) => {
    const auth = await authenticateUser(pool, request, { config });
    if (!uuid(request.query.linkId)) throw new ApiError(400, 'INVALID_INPUT', '해제할 연결 ID가 필요해요.');
    const linkId = request.query.linkId.toLowerCase();
    await retryableTransaction(pool, async (client) => {
      const scope = await lockLinkScope(client, { userIds: [auth.userId] });
      await requireCurrentAuth(client, auth);
      const active = await reconcileLinks(client, scope.deviceIds);
      const link = active.find((row) => row.id === linkId && row.auth_session_id === auth.id);
      if (link) await endLinks(client, [link]);
    });
    response.status(204).end();
  }));
  return router;
}
