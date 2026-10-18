import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { retryableTransaction } from './lib/db.js';
import { ApiError } from './lib/http.js';
import { newToken, hashToken, uuid } from './lib/security.js';
import { deviceDto, validateLocation } from './routes/devices.js';
import { lockLinkScope, endLinks } from './services/links.js';

const usage = `Usage: pnpm device <command> [options]
  create --name "기기 이름" [--station-id UUID] [--hidden]
  enrollment --id UUID             Issue a fresh code without replacing credentials
  rebind --id UUID                 Revoke credentials and links; preserve ID, QR, location
  qr --id UUID                     Display the existing QR URL without changing it
  rotate --id UUID                 Replace QR; existing user connection remains
  location --id UUID --latitude N --longitude N [--accuracy N] [--captured-at ISO]
  disable|enable|hide|show --id UUID
Registration codes are displayed once and expire after the configured enrollment period.
This CLI is an operator tool. No administrator HTTP endpoints are exposed.`;

function parseOptions(args) {
  const options = {};
  const allowed = new Set(['name', 'station-id', 'hidden', 'id', 'latitude', 'longitude', 'accuracy', 'captured-at']);
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (!option.startsWith('--') || !allowed.has(option.slice(2))) throw new Error(usage);
    const key = option.slice(2);
    if (Object.hasOwn(options, key)) throw new Error(`Duplicate option: ${option}`);
    if (key === 'hidden') options[key] = true;
    else {
      const value = args[++index];
      if (value === undefined || value.startsWith('--')) throw new Error(`Missing value: ${option}`);
      options[key] = value;
    }
  }
  return options;
}

async function uniqueQr(client) {
  for (;;) {
    const token = newToken();
    const collision = await client.query(`SELECT 1 FROM devices WHERE qr_token = $1
      UNION ALL SELECT 1 FROM device_qr_revocations WHERE token_hash = $2 LIMIT 1`, [token, hashToken(token)]);
    if (!collision.rowCount) return token;
  }
}

async function issueEnrollment(client, deviceId, config) {
  const code = newToken().slice(0, 16);
  await client.query(`UPDATE device_enrollments SET expires_at = GREATEST(created_at, clock_timestamp())
    WHERE device_id = $1 AND used_at IS NULL AND expires_at > clock_timestamp()`, [deviceId]);
  const row = (await client.query(`INSERT INTO device_enrollments (device_id, code_hash, expires_at)
    VALUES ($1, $2, clock_timestamp() + ($3 * interval '1 millisecond')) RETURNING expires_at`,
  [deviceId, hashToken(code), config.enrollmentMs])).rows[0];
  return { enrollmentCode: code, enrollmentExpiresAt: row.expires_at };
}

function qr(device, config) {
  const url = new URL('/connect', config.publicAppOrigin);
  url.searchParams.set('token', device.qr_token);
  return { token: device.qr_token, url: url.toString(), version: device.qr_version };
}

export async function runDeviceCommand({ pool, config, args }) {
  const [command, ...rawOptions] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) return { help: usage };
  const commands = new Set(['create', 'enrollment', 'rebind', 'qr', 'rotate', 'location', 'disable', 'enable', 'hide', 'show']);
  if (!commands.has(command)) throw new Error(usage);
  const options = parseOptions(rawOptions);
  if (command === 'create') {
    if (typeof options.name !== 'string' || !options.name.trim() || options.name.trim().length > 100) {
      throw new Error('Provide --name with 1 to 100 characters.');
    }
    if (options['station-id'] !== undefined && !uuid(options['station-id'])) throw new Error('--station-id must be a UUID.');
    return retryableTransaction(pool, async (client) => {
      const device = (await client.query(`INSERT INTO devices (name, station_id, qr_token, is_map_visible)
        VALUES ($1, $2, $3, $4) RETURNING *`,
      [options.name.trim(), options['station-id'] || null, await uniqueQr(client), !options.hidden])).rows[0];
      return { device: deviceDto(device), qr: qr(device, config), ...await issueEnrollment(client, device.id, config) };
    });
  }
  if (!uuid(options.id)) throw new Error('--id must be a UUID.');
  options.id = options.id.toLowerCase();
  let location;
  if (command === 'location') {
    if (options.latitude === undefined || options.longitude === undefined
        || options.latitude.trim() === '' || options.longitude.trim() === '') throw new Error('--latitude and --longitude are required.');
    location = validateLocation({
      latitude: Number(options.latitude), longitude: Number(options.longitude),
      ...(options.accuracy !== undefined ? { accuracyMeters: Number(options.accuracy) } : {}),
      capturedAt: options['captured-at'] || new Date().toISOString(),
    });
  }
  return retryableTransaction(pool, async (client) => {
    const scope = await lockLinkScope(client, { deviceIds: [options.id] });
    let device = scope.devices.find((row) => row.id === options.id);
    if (!device) throw new ApiError(404, 'NOT_FOUND', '기기를 찾을 수 없어요.');
    let enrollment;
    if (['rebind', 'disable'].includes(command)) {
      await client.query(`UPDATE device_credentials SET revoked_at = clock_timestamp()
        WHERE device_id = $1 AND revoked_at IS NULL`, [device.id]);
      const active = (await client.query(`SELECT id FROM device_link_sessions
        WHERE device_id = $1 AND status = 'LINKED' ORDER BY id FOR UPDATE`, [device.id])).rows;
      await endLinks(client, active);
      await client.query(`UPDATE device_enrollments SET expires_at = GREATEST(created_at, clock_timestamp())
        WHERE device_id = $1 AND used_at IS NULL AND expires_at > clock_timestamp()`, [device.id]);
    }
    if (['enrollment', 'rebind'].includes(command)) {
      if (device.status !== 'ACTIVE') throw new ApiError(409, 'DEVICE_UNAVAILABLE', 'Enable the device before issuing enrollment.');
      if (command === 'enrollment') {
        const credential = (await client.query(`SELECT id FROM device_credentials
          WHERE device_id = $1 AND revoked_at IS NULL FOR UPDATE`, [device.id])).rows[0];
        if (credential) throw new ApiError(409, 'DEVICE_ALREADY_REGISTERED', 'Use rebind to replace the existing credential.');
      }
      enrollment = await issueEnrollment(client, device.id, config);
    } else if (command === 'rotate') {
      const token = await uniqueQr(client);
      await client.query(`INSERT INTO device_qr_revocations (token_hash, device_id, qr_version)
        VALUES ($1, $2, $3)`, [hashToken(device.qr_token), device.id, device.qr_version]);
      device = (await client.query(`UPDATE devices SET qr_token = $2, qr_version = qr_version + 1,
        updated_at = clock_timestamp() WHERE id = $1 RETURNING *`, [device.id, token])).rows[0];
    } else if (command === 'location') {
      device = (await client.query(`UPDATE devices SET latitude = $2, longitude = $3,
        location_accuracy_meters = $4, location_captured_at = $5,
        location_updated_at = clock_timestamp(), location_source = 'ADMIN', updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *`, [device.id, location.latitude, location.longitude, location.accuracyMeters, location.capturedAt])).rows[0];
    } else if (['disable', 'enable', 'hide', 'show'].includes(command)) {
      const field = ['disable', 'enable'].includes(command) ? 'status' : 'is_map_visible';
      const value = field === 'status' ? (command === 'enable' ? 'ACTIVE' : 'DISABLED') : command === 'show';
      device = (await client.query(`UPDATE devices SET ${field} = $2, updated_at = clock_timestamp()
        WHERE id = $1 RETURNING *`, [device.id, value])).rows[0];
    }
    return { device: deviceDto(device), qr: qr(device, config), ...enrollment };
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let pool;
  try {
    const config = loadConfig();
    pool = createPool(config.database);
    const result = await runDeviceCommand({ pool, config, args: process.argv.slice(2) });
    console.log(result.help || JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof ApiError || !error.code ? error.message : `Device operation failed (${error.code}).`);
    process.exitCode = 1;
  } finally {
    if (pool) await pool.end();
  }
}
