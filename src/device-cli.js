import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { retryableTransaction } from './lib/db.js';
import { ApiError } from './lib/http.js';
import { uuid } from './lib/security.js';
import { deviceDto } from './routes/devices.js';
import { createManagedDevice, issueDeviceEnrollment, lockManagedDevice, managedQr,
  patchManagedDevice, rotateManagedQr, validateDevicePatch } from './services/device-management.js';

const usage = `Usage: pnpm device <command> [options]
  create --name "기기 이름" [--station-id UUID] [--hidden]
  enrollment --id UUID             Issue a fresh code without replacing credentials
  rebind --id UUID                 Revoke credentials and links; preserve ID, QR, location
  qr --id UUID                     Display the existing QR URL without changing it
  rotate --id UUID                 Replace QR; existing user connection remains
  location --id UUID --latitude N --longitude N [--accuracy N] [--captured-at ISO]
  disable|enable|hide|show --id UUID
Registration codes are displayed once and expire after the configured enrollment period.
This CLI is an operator tool and shares device transition rules with the administrator API.`;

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
      const device = await createManagedDevice(client, {
        name: options.name.trim(), stationId: options['station-id'] || null, isMapVisible: !options.hidden,
      });
      return { device: deviceDto(device), qr: managedQr(device, config), ...await issueDeviceEnrollment(client, device, config) };
    });
  }
  if (!uuid(options.id)) throw new Error('--id must be a UUID.');
  options.id = options.id.toLowerCase();
  let location;
  if (command === 'location') {
    if (options.latitude === undefined || options.longitude === undefined
        || options.latitude.trim() === '' || options.longitude.trim() === '') throw new Error('--latitude and --longitude are required.');
    location = validateDevicePatch({ location: {
      latitude: Number(options.latitude), longitude: Number(options.longitude),
      ...(options.accuracy !== undefined ? { accuracyMeters: Number(options.accuracy) } : {}),
      capturedAt: options['captured-at'] || new Date().toISOString(),
    } }).location;
  }
  return retryableTransaction(pool, async (client) => {
    let device = await lockManagedDevice(client, options.id);
    let enrollment;
    if (['enrollment', 'rebind'].includes(command)) {
      enrollment = await issueDeviceEnrollment(client, device, config, { rebind: command === 'rebind' });
    } else if (command === 'rotate') {
      device = await rotateManagedQr(client, device);
    } else if (command === 'location') {
      device = await patchManagedDevice(client, device, { location });
    } else if (['disable', 'enable', 'hide', 'show'].includes(command)) {
      const field = ['disable', 'enable'].includes(command) ? 'status' : 'isMapVisible';
      const value = field === 'status' ? (command === 'enable' ? 'ACTIVE' : 'DISABLED') : command === 'show';
      device = await patchManagedDevice(client, device, { [field]: value });
    }
    return { device: deviceDto(device), qr: managedQr(device, config), ...enrollment };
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
