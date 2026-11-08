import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';

async function startApp(t, pool) {
  const server = createServer(createApp({ pool }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('liveness stays available without querying PostgreSQL', async (t) => {
  let queries = 0;
  const url = await startApp(t, {
    async query() {
      queries += 1;
      throw new Error('database is offline');
    },
  });

  const response = await fetch(`${url}/api/health/live`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { data: { status: 'ok' } });
  assert.equal(queries, 0);
});

test('readiness checks PostgreSQL before reporting ready', async (t) => {
  const statements = [];
  const url = await startApp(t, {
    async query(statement) {
      statements.push(statement);
      return { rows: [{ '?column?': 1 }] };
    },
  });

  const response = await fetch(`${url}/api/health`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    data: { status: 'ok', database: 'ready' },
  });
  assert.equal(statements.length, 1);
  assert.match(statements[0], /select\s+1/i);
});

test('database failure returns a safe error and recovers on the next check', async (t) => {
  let available = false;
  const secret = 'postgres://sensitive-user:sensitive-password@private-host/db';
  const url = await startApp(t, {
    async query() {
      if (!available) throw new Error(secret);
      return { rows: [{ '?column?': 1 }] };
    },
  });

  const failed = await fetch(`${url}/api/health`);
  const body = await failed.text();

  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(body), {
    error: {
      code: 'DATABASE_UNAVAILABLE',
      message: '데이터베이스 연결을 확인할 수 없어요.',
    },
  });
  assert.ok(!body.includes(secret));
  assert.ok(!body.includes('stack'));

  available = true;
  const recovered = await fetch(`${url}/api/health`);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).data.database, 'ready');
});

test('unknown API routes and malformed JSON use the shared error envelope', async (t) => {
  const url = await startApp(t, { async query() { throw new Error('unused'); } });

  const missing = await fetch(`${url}/api/does-not-exist`);
  assert.equal(missing.status, 404);
  const missingBody = await missing.json();
  assert.equal(missingBody.error.code, 'NOT_FOUND');
  assert.equal(typeof missingBody.error.message, 'string');
  assert.equal(missingBody.data, undefined);

  const invalid = await fetch(`${url}/api/does-not-exist`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"invalid":',
  });
  assert.equal(invalid.status, 400);
  const invalidBody = await invalid.json();
  assert.equal(invalidBody.error.code, 'INVALID_JSON');
  assert.equal(typeof invalidBody.error.message, 'string');
  assert.equal(invalidBody.data, undefined);
  assert.equal(invalidBody.error.stack, undefined);
});

test('internal API failures expose a request ID and log only safe diagnostics', async (t) => {
  const secret = 'postgres://private-user:private-password@private-host/poopoint';
  const databaseError = Object.assign(new Error(secret), {
    code: '23514',
    constraint: 'device_service_operations_status_check',
    table: 'device_service_operations',
    detail: secret,
  });
  const logs = [];
  const original = console.error;
  console.error = (...values) => logs.push(values);
  t.after(() => { console.error = original; });
  const url = await startApp(t, { async query() { throw databaseError; } });

  const response = await fetch(`${url}/api/devices`);
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.match(body.error.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(response.headers.get('x-request-id'), body.error.requestId);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'API_REQUEST_FAILED');
  assert.deepEqual(logs[0][1], {
    requestId: body.error.requestId,
    method: 'GET',
    route: '/devices',
    code: '23514',
    constraint: 'device_service_operations_status_check',
    table: 'device_service_operations',
  });
  assert.ok(!JSON.stringify(logs).includes(secret));
  assert.ok(!JSON.stringify(body).includes(secret));
});
