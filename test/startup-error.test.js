import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createApiConfig, loadConfig, ConfigurationError } from '../src/config.js';
import { startupErrorDetails } from '../src/lib/startup-error.js';

test('invalid URL settings identify their field without exposing the input', () => {
  const secret = 'private-url-secret';
  for (const field of ['PUBLIC_APP_ORIGIN', 'ALLOWED_ORIGINS']) {
    for (const value of [secret, `https://app.example.com/${secret}`, 'https://app.example.com/',
      `https://user:${secret}@app.example.com`, `https://app.example.com?token=${secret}`,
      `https://app.example.com#${secret}`, 'ftp://app.example.com']) {
      assert.throws(() => createApiConfig({ [field]: value }), (error) => {
        assert.ok(error instanceof ConfigurationError);
        const details = startupErrorDetails('configuration', error);
        assert.equal(details.code, 'CONFIGURATION_INVALID');
        assert.equal(details.field, field);
        assert.match(details.message, new RegExp(field));
        assert.ok(!JSON.stringify(details).includes(secret));
        return true;
      });
    }
  }
});

test('other configuration failures retain useful field names and valid origins stay strict', () => {
  for (const [field, value] of [['COOKIE_SECURE', 'bad-secret'], ['DEVICE_SESSION_DAYS', '-1']]) {
    assert.throws(() => createApiConfig({ [field]: value }), (error) => {
      assert.equal(error.field, field);
      assert.ok(!JSON.stringify(startupErrorDetails('configuration', error)).includes(value));
      return true;
    });
  }
  assert.throws(() => loadConfig({}), { code: 'CONFIGURATION_INVALID', field: 'PGPASSWORD' });
  const config = createApiConfig({ PUBLIC_APP_ORIGIN: 'https://app.example.com', ALLOWED_ORIGINS: 'https://device.example.com' });
  assert.equal(config.publicAppOrigin, 'https://app.example.com');
  assert.equal(config.cookieSecure, true);
  assert.deepEqual(config.allowedOrigins, ['https://app.example.com', 'https://device.example.com']);
});

test('wrapped PostgreSQL errors reveal only their code, never the message or connection URL', () => {
  const secret = 'postgres://private-user:private-password@private-host/db';
  const cause = Object.assign(new Error(secret), { code: '28P01' });
  const error = new Error(secret, { cause });
  assert.deepEqual(startupErrorDetails('database-migration', error), { stage: 'database-migration', code: '28P01' });
  const malformed = Object.assign(new Error(secret), { code: secret });
  malformed.cause = malformed;
  assert.deepEqual(startupErrorDetails('database-migration', malformed), { stage: 'database-migration', code: 'UNKNOWN' });
  const aggregate = new AggregateError([Object.assign(new Error(secret), { code: 'ECONNREFUSED' })], secret);
  assert.deepEqual(startupErrorDetails('database-migration', aggregate), { stage: 'database-migration', code: 'ECONNREFUSED' });
  const spoofed = Object.assign(new Error(secret), { name: 'ConfigurationError', input: secret });
  assert.deepEqual(startupErrorDetails('configuration', spoofed), { stage: 'configuration', code: 'UNKNOWN' });
});

test('server startup reports invalid origins without echoing environment secrets', () => {
  const secret = 'startup-private-secret';
  const result = spawnSync(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, DATABASE_URL: '', PGPASSWORD: secret, PUBLIC_APP_ORIGIN: secret },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1, result.error?.message);
  assert.match(result.stderr, /configuration/);
  assert.match(result.stderr, /CONFIGURATION_INVALID/);
  assert.match(result.stderr, /PUBLIC_APP_ORIGIN/);
  assert.ok(!result.stderr.includes(secret));
  assert.ok(!result.stdout.includes(secret));
});
