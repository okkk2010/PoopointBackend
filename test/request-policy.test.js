import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { createApiConfig } from '../src/config.js';
import { requestPolicy } from '../src/lib/request-policy.js';

test('blank Compose cookie setting follows the user HTTPS origin and accepts explicit overrides', () => {
  assert.equal(createApiConfig({ COOKIE_SECURE: '' }).cookieSecure, false);
  const deployment = { PUBLIC_APP_ORIGIN: 'https://app.example.com', ALLOWED_ORIGINS: 'https://device.example.com' };
  assert.equal(createApiConfig(deployment).cookieSecure, true);
  const automatic = createApiConfig({ ...deployment, COOKIE_SECURE: '' });
  assert.equal(automatic.cookieSecure, true);
  assert.equal(automatic.publicAppOrigin, 'https://app.example.com');
  assert.ok(automatic.allowedOrigins.includes('https://device.example.com'));
  assert.equal(createApiConfig({ ...deployment, COOKIE_SECURE: 'false' }).cookieSecure, false);
  assert.equal(createApiConfig({ COOKIE_SECURE: 'true' }).cookieSecure, true);
  assert.throws(() => createApiConfig({ COOKIE_SECURE: 'yes' }), /COOKIE_SECURE must be true or false/);
});

test('route casing and trailing slashes share one authentication rate limit', () => {
  const middleware = requestPolicy({ allowedOrigins: [], authRateLimit: 1 });
  const response = { set() {}, vary() {} };
  let result;
  const send = (path) => middleware({ method: 'POST', path, ip: '127.0.0.1', get: () => undefined }, response, (error) => { result = error; });
  send('/api/device-auth/register');
  assert.equal(result, undefined);
  send('/API/DEVICE-AUTH/REGISTER/');
  assert.equal(result.status, 429);
  assert.equal(result.code, 'RATE_LIMITED');
});

test('untrusted origins cannot reach mutations and allowed origins get credentialed CORS', async (t) => {
  let calls = 0;
  const app = createApp({ pool: { async query() { calls++; return { rows: [] }; } } });
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
  const blocked = await fetch(url, { method: 'POST', headers: { Origin: 'https://untrusted.invalid', 'Content-Type': 'application/json' }, body: JSON.stringify({ nickname: '검수회원' }) });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error.code, 'ORIGIN_NOT_ALLOWED');
  assert.equal(calls, 0);
  for (const host of ['127.0.0.1', 'localhost']) {
    for (const port of [5173, 4173, 5174, 4174]) {
      const origin = `http://${host}:${port}`;
      const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: origin } });
      assert.equal(preflight.status, 204, origin);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    }
  }
});
