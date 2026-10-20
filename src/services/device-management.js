import { ApiError } from '../lib/http.js';
import { hashToken, newToken, uuid } from '../lib/security.js';
import { validateLocation } from '../routes/devices.js';
import { endLinks, lockLinkScope } from './links.js';

// Device changes use the same monotonic, millisecond version exposed by JSON.
const nextVersion = "GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')";
const notFound = () => new ApiError(404, 'NOT_FOUND', '기기를 찾을 수 없어요.');

export async function lockManagedDevice(client, id) {
  if (!uuid(id)) throw notFound();
  const scope = await lockLinkScope(client, { deviceIds: [id.toLowerCase()] });
  const device = scope.devices.find((row) => row.id === id.toLowerCase());
  if (!device) throw notFound();
  return device;
}

export function managedQr(device, config) {
  const url = new URL('/connect', config.publicAppOrigin);
  url.searchParams.set('token', device.qr_token);
  return { token: device.qr_token, url: url.toString(), version: device.qr_version };
}

async function uniqueQr(client) {
  for (;;) {
    const token = newToken();
    const collision = await client.query(`SELECT 1 FROM devices WHERE qr_token = $1
      UNION ALL SELECT 1 FROM device_qr_revocations WHERE token_hash = $2 LIMIT 1`, [token, hashToken(token)]);
    if (!collision.rowCount) return token;
  }
}

export function validateDevicePatch(body, { create = false } = {}) {
  const data = {};
  if (create || Object.hasOwn(body, 'name')) {
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) {
      throw new ApiError(400, 'INVALID_INPUT', '기기 이름은 1~100자로 입력해 주세요.');
    }
    data.name = body.name.trim();
  }
  if (Object.hasOwn(body, 'stationId')) {
    if (body.stationId !== null && !uuid(body.stationId)) {
      throw new ApiError(400, 'INVALID_INPUT', '올바른 Station ID를 입력해 주세요.');
    }
    data.stationId = body.stationId?.toLowerCase() ?? null;
  }
  if (Object.hasOwn(body, 'isMapVisible')) {
    if (typeof body.isMapVisible !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', '지도 공개 여부를 확인해 주세요.');
    data.isMapVisible = body.isMapVisible;
  }
  if (Object.hasOwn(body, 'status')) {
    if (!['ACTIVE', 'DISABLED'].includes(body.status)) throw new ApiError(400, 'INVALID_INPUT', '기기 상태를 확인해 주세요.');
    data.status = body.status;
  }
  if (Object.hasOwn(body, 'location')) {
    // Operators may explicitly record unknown accuracy, including valid 0/0 coordinates.
    const value = body.location;
    data.location = validateLocation(value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, ...(value.accuracyMeters === null ? { accuracyMeters: undefined } : {}) } : value);
  }
  return data;
}

async function requireStation(client, stationId) {
  if (stationId && !(await client.query('SELECT id FROM stations WHERE id = $1', [stationId])).rowCount) {
    throw new ApiError(400, 'STATION_NOT_FOUND', '연결할 Station을 찾을 수 없어요.');
  }
}

export async function createManagedDevice(client, input) {
  await requireStation(client, input.stationId);
  return (await client.query(`INSERT INTO devices (name, station_id, qr_token, is_map_visible)
    VALUES ($1, $2, $3, $4) RETURNING *`,
  [input.name, input.stationId ?? null, await uniqueQr(client), input.isMapVisible ?? true])).rows[0];
}

async function expireEnrollments(client, id) {
  await client.query(`UPDATE device_enrollments SET expires_at = GREATEST(created_at, clock_timestamp())
    WHERE device_id = $1 AND used_at IS NULL AND expires_at > clock_timestamp()`, [id]);
}

async function revokeDevice(client, device, reason, correlationId) {
  // lockManagedDevice acquired Device then User locks before credential/link locks.
  await client.query(`UPDATE device_credentials SET revoked_at = clock_timestamp()
    WHERE device_id = $1 AND revoked_at IS NULL`, [device.id]);
  const links = (await client.query(`SELECT id FROM device_link_sessions
    WHERE device_id = $1 AND status = 'LINKED' ORDER BY id FOR UPDATE`, [device.id])).rows;
  await endLinks(client, links, 'RELEASED', reason, correlationId);
  await expireEnrollments(client, device.id);
}

export async function patchManagedDevice(client, device, patch, { correlationId } = {}) {
  await requireStation(client, patch.stationId);
  if (patch.status === 'DISABLED' && device.status !== 'DISABLED') {
    await revokeDevice(client, device, 'DEVICE_DISABLED', correlationId);
  }
  const values = [device.id];
  const assignments = [];
  for (const [field, column] of [['name', 'name'], ['stationId', 'station_id'], ['status', 'status'], ['isMapVisible', 'is_map_visible']]) {
    if (Object.hasOwn(patch, field)) {
      values.push(patch[field]);
      assignments.push(`${column} = $${values.length}`);
    }
  }
  if (patch.location) {
    for (const [key, column] of [['latitude', 'latitude'], ['longitude', 'longitude'], ['accuracyMeters', 'location_accuracy_meters'], ['capturedAt', 'location_captured_at']]) {
      values.push(patch.location[key]);
      assignments.push(`${column} = $${values.length}`);
    }
    assignments.push("location_updated_at = clock_timestamp()", "location_source = 'ADMIN'");
  }
  if (!assignments.length) throw new ApiError(400, 'INVALID_INPUT', '변경할 기기 정보를 입력해 주세요.');
  assignments.push(`updated_at = ${nextVersion}`);
  return (await client.query(`UPDATE devices SET ${assignments.join(', ')} WHERE id = $1 RETURNING *`, values)).rows[0];
}

export async function issueDeviceEnrollment(client, device, config, { rebind = false, correlationId } = {}) {
  if (device.status !== 'ACTIVE') throw new ApiError(409, 'DEVICE_UNAVAILABLE', '활성화한 기기에 등록 코드를 발급할 수 있어요.');
  if (rebind) await revokeDevice(client, device, 'DEVICE_REBOUND', correlationId);
  else {
    const credential = (await client.query(`SELECT id FROM device_credentials
      WHERE device_id = $1 AND revoked_at IS NULL FOR UPDATE`, [device.id])).rows[0];
    if (credential) throw new ApiError(409, 'DEVICE_ALREADY_REGISTERED', '기존 인증을 교체하려면 재바인딩을 사용해 주세요.');
  }
  await expireEnrollments(client, device.id);
  const code = newToken().slice(0, 16);
  const row = (await client.query(`INSERT INTO device_enrollments (device_id, code_hash, expires_at)
    VALUES ($1, $2, clock_timestamp() + ($3 * interval '1 millisecond')) RETURNING expires_at`,
  [device.id, hashToken(code), config.enrollmentMs])).rows[0];
  await client.query(`UPDATE devices SET updated_at = ${nextVersion} WHERE id = $1`, [device.id]);
  return { enrollmentCode: code, enrollmentExpiresAt: row.expires_at };
}

export async function rotateManagedQr(client, device) {
  const token = await uniqueQr(client);
  await client.query(`INSERT INTO device_qr_revocations (token_hash, device_id, qr_version)
    VALUES ($1, $2, $3)`, [hashToken(device.qr_token), device.id, device.qr_version]);
  return (await client.query(`UPDATE devices SET qr_token = $2, qr_version = qr_version + 1,
    updated_at = ${nextVersion} WHERE id = $1 RETURNING *`, [device.id, token])).rows[0];
}
