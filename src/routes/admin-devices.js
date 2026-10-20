import { Router } from 'express';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import { adminAuth, requirePermission } from '../lib/admin-auth.js';
import { parsePage, pageRows } from '../lib/pagination.js';
import { uuid } from '../lib/security.js';
import { adminLogDto, requireReason, requireVersion, runAdminMutation, writeAdminAudit } from '../services/admin.js';
import { deviceDto } from './devices.js';
import { createManagedDevice, issueDeviceEnrollment, lockManagedDevice, managedQr,
  patchManagedDevice, rotateManagedQr, validateDevicePatch } from '../services/device-management.js';
import { reconcileAdminActivity } from '../services/admin-activity.js';

const invalid = () => new ApiError(400, 'INVALID_REQUEST', '조회 조건을 확인해 주세요.');
const notFound = () => new ApiError(404, 'NOT_FOUND', '기기를 찾을 수 없어요.');

const detailSelect = `SELECT d.*,
  EXISTS (SELECT 1 FROM device_credentials c WHERE c.device_id = d.id
    AND c.revoked_at IS NULL) AS has_credential,
  (SELECT jsonb_build_object('id', l.id, 'userId', l.user_id, 'nickname', u.nickname,
      'linkedAt', l.linked_at, 'expiresAt', LEAST(l.link_expires_at, a.expires_at))
    FROM device_link_sessions l JOIN device_occupancies o ON o.active_link_id = l.id AND o.device_id = d.id
    JOIN auth_sessions a ON a.id = l.auth_session_id JOIN users u ON u.id = l.user_id
    WHERE l.device_id = d.id AND l.status = 'LINKED' AND l.link_expires_at > clock_timestamp()
      AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp() AND d.status = 'ACTIVE'
      AND u.status = 'ACTIVE' LIMIT 1) AS current_link,
  d.created_at::text AS cursor_created_at FROM devices d`;

export function adminDeviceDto(row) {
  return { ...deviceDto(row), registeredAt: row.registered_at, createdAt: row.created_at,
    updatedAt: row.updated_at, qrVersion: row.qr_version,
    hasCredential: Boolean(row.has_credential), currentLink: row.current_link ?? null };
}

async function detail(client, id) {
  if (!uuid(id)) throw notFound();
  const row = (await client.query(`${detailSelect} WHERE d.id = $1`, [id])).rows[0];
  if (!row) throw notFound();
  return adminDeviceDto(row);
}

function checkedBody(request, allowed) {
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some((field) => !allowed.includes(field))) {
    throw new ApiError(400, 'INVALID_INPUT', '허용된 기기 정보만 보내 주세요.');
  }
  return body;
}

function audit(request, client, deviceId, action, reason, changes) {
  return writeAdminAudit(client, { adminId: request.admin.id, targetType: 'DEVICE', targetId: deviceId,
    action, reason, changes, correlationId: request.correlationId });
}

export function createAdminDevicesRouter({ pool, config }) {
  const router = Router();
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  router.use(adminAuth({ pool, config }));

  router.get('/devices', requirePermission('devices:read'), asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const values = [];
    const conditions = [];
    const add = (value, condition) => { values.push(value); conditions.push(condition.replaceAll('?', `$${values.length}`)); };
    const { q, registration, status, isMapVisible } = request.query;
    if (q !== undefined) {
      if (typeof q !== 'string' || q.length > 100) throw invalid();
      add(`%${q.trim().replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`, '(d.name ILIKE ? OR d.id::text ILIKE ?)');
    }
    if (registration !== undefined) {
      if (!['registered', 'reserved'].includes(registration)) throw invalid();
      conditions.push(`d.registered_at IS ${registration === 'registered' ? 'NOT ' : ''}NULL`);
    }
    if (status !== undefined) {
      if (!['ACTIVE', 'DISABLED'].includes(status)) throw invalid();
      add(status, 'd.status = ?');
    }
    if (isMapVisible !== undefined) {
      if (!['true', 'false'].includes(isMapVisible)) throw invalid();
      add(isMapVisible === 'true', 'd.is_map_visible = ?');
    }
    if (cursor) {
      values.push(cursor.createdAt, cursor.id);
      conditions.push(`(d.created_at, d.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
    }
    values.push(limit + 1);
    const rows = (await pool.query(`${detailSelect} ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY d.created_at DESC, d.id DESC LIMIT $${values.length}`, values)).rows;
    json(response, pageRows(rows, limit, adminDeviceDto));
  }));

  router.get('/devices/:id', requirePermission('devices:read'), asyncHandler(async (request, response) => {
    json(response, await detail(pool, request.params.id));
  }));

  router.post('/devices', requirePermission('devices:update'), asyncHandler(async (request, response) => {
    const body = checkedBody(request, ['name', 'stationId', 'isMapVisible']);
    const input = validateDevicePatch(body, { create: true });
    const result = await runAdminMutation({ pool, request, operation: 'device.create' }, async (client) => {
      const device = await createManagedDevice(client, input);
      await audit(request, client, device.id, 'DEVICE_CREATE', '기기 준비', {
        name: { before: null, after: device.name }, stationId: { before: null, after: device.station_id },
        isMapVisible: { before: null, after: device.is_map_visible },
      });
      return { status: 201, data: { device: await detail(client, device.id) } };
    });
    response.status(result.status).json(result.body);
  }));

  router.patch('/devices/:id', requirePermission('devices:update'), asyncHandler(async (request, response) => {
    const body = checkedBody(request, ['name', 'stationId', 'location', 'status', 'isMapVisible', 'expectedUpdatedAt', 'reason']);
    const reason = requireReason(body);
    const patch = validateDevicePatch(body);
    if (!Object.keys(patch).length) throw new ApiError(400, 'INVALID_INPUT', '변경할 기기 정보를 입력해 주세요.');
    const result = await runAdminMutation({ pool, request, operation: 'device.update' }, async (client) => {
      const old = await lockManagedDevice(client, request.params.id);
      requireVersion(old, body.expectedUpdatedAt);
      const saved = await patchManagedDevice(client, old, patch, { correlationId: request.correlationId });
      const before = adminDeviceDto(old);
      const after = adminDeviceDto(saved);
      const changes = Object.fromEntries(Object.keys(patch).map((field) => [field, { before: before[field], after: after[field] }]));
      await audit(request, client, saved.id, 'DEVICE_UPDATE', reason, changes);
      return { data: await detail(client, saved.id) };
    });
    response.status(result.status).json(result.body);
  }));

  for (const [path, rebind] of [['enrollment-codes', false], ['rebind', true]]) {
    router.post(`/devices/:id/${path}`, requirePermission('devices:enroll'), asyncHandler(async (request, response) => {
      const body = checkedBody(request, ['expectedUpdatedAt', 'reason']);
      const reason = requireReason(body);
      const result = await runAdminMutation({ pool, request, operation: rebind ? 'device.rebind' : 'device.enroll' }, async (client) => {
        const device = await lockManagedDevice(client, request.params.id);
        requireVersion(device, body.expectedUpdatedAt);
        const enrollment = await issueDeviceEnrollment(client, device, config, { rebind, correlationId: request.correlationId });
        await audit(request, client, device.id, rebind ? 'DEVICE_REBIND' : 'DEVICE_ENROLLMENT_ISSUE', reason,
          { enrollmentIssued: true, ...(rebind ? { credentialsRevoked: true, linksTerminated: true } : {}) });
        const deviceData = rebind ? { device: await detail(client, device.id) } : {};
        return { data: { ...enrollment, ...deviceData },
          replayData: { enrollmentExpiresAt: enrollment.enrollmentExpiresAt, enrollmentCodeUnavailable: true, ...deviceData } };
      });
      response.status(result.status).json(result.body);
    }));
  }

  router.post('/devices/:id/qr', requirePermission('devices:qr'), asyncHandler(async (request, response) => {
    if (!uuid(request.params.id)) throw notFound();
    const row = (await pool.query('SELECT * FROM devices WHERE id = $1', [request.params.id])).rows[0];
    if (!row) throw notFound();
    json(response, managedQr(row, config));
  }));

  router.post('/devices/:id/qr/rotate', requirePermission('devices:qr'), asyncHandler(async (request, response) => {
    const body = checkedBody(request, ['expectedUpdatedAt', 'reason']);
    const reason = requireReason(body);
    const result = await runAdminMutation({ pool, request, operation: 'device.qr.rotate' }, async (client) => {
      const old = await lockManagedDevice(client, request.params.id);
      requireVersion(old, body.expectedUpdatedAt);
      const saved = await rotateManagedQr(client, old);
      await audit(request, client, saved.id, 'DEVICE_QR_ROTATE', reason,
        { qrVersion: { before: old.qr_version, after: saved.qr_version } });
      return { data: managedQr(saved, config) };
    });
    response.status(result.status).json(result.body);
  }));

  router.get('/devices/:id/access-logs', requirePermission('devices:read'), asyncHandler(async (request, response) => {
    if (!uuid(request.params.id) || !(await pool.query('SELECT id FROM devices WHERE id = $1', [request.params.id])).rowCount) throw notFound();
    const { limit, cursor } = parsePage(request.query);
    const values = [request.params.id];
    const conditions = ['m.device_id = $1'];
    for (const [key, column, allowed] of [['eventType', 'm.event_type', ['SIGNUP', 'LOGIN', 'DEVICE_CLAIM', 'DEVICE_RELEASE']], ['result', 'm.result', ['SUCCESS', 'FAILURE']]]) {
      if (request.query[key] !== undefined) {
        if (!allowed.includes(request.query[key])) throw invalid();
        values.push(request.query[key]);
        conditions.push(`${column} = $${values.length}`);
      }
    }
    for (const [key, operator] of [['from', '>='], ['to', '<']]) {
      const value = request.query[key];
      if (value !== undefined) {
        if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) throw invalid();
        values.push(value);
        conditions.push(`m.occurred_at ${operator} $${values.length}::timestamptz`);
      }
    }
    if (request.query.from && request.query.to && Date.parse(request.query.from) > Date.parse(request.query.to)) throw invalid();
    if (cursor) {
      values.push(cursor.createdAt, cursor.id);
      conditions.push(`(m.occurred_at, m.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
    }
    values.push(limit + 1);
    await reconcileAdminActivity(pool, { deviceId: request.params.id });
    const rows = (await pool.query(`SELECT m.*, m.occurred_at::text AS cursor_created_at, u.nickname, d.name AS device_name,
        l.linked_at, l.released_at, l.status AS link_status, l.end_reason,
        CASE WHEN l.released_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM l.released_at - l.linked_at))::float8 ELSE NULL END AS duration_seconds
      FROM member_access_logs m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN devices d ON d.id = m.device_id
      LEFT JOIN device_link_sessions l ON l.id = m.link_id WHERE ${conditions.join(' AND ')}
      ORDER BY m.occurred_at DESC, m.id DESC LIMIT $${values.length}`, values)).rows;
    json(response, pageRows(rows, limit, adminLogDto));
  }));
  return router;
}
