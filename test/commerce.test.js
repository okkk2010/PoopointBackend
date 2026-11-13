import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { isolatedDatabase, integrationTestOptions } from './helpers/database.js';

async function setup(t) {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const server = createServer(createApp({ pool }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (path, { cookie, body, key, method = 'GET' } = {}) => {
    const response = await fetch(base + path, { method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: response.status === 204 ? null : await response.json(),
      cookie: response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ') };
  };
  const signup = async (nickname) => {
    const response = await request('/auth/signup', { method: 'POST', body: { nickname } });
    assert.equal(response.status, 201);
    return response;
  };
  const product = async (price = 1200, order = 0) => (await pool.query(`
    INSERT INTO shop_products(name,brand,price_points,sort_order)
    VALUES('검수상품','테스트',$1,$2) RETURNING id`, [price, order])).rows[0];
  return { pool, request, signup, product };
}

test('demo catalog is available while owned collections start empty', integrationTestOptions, async (t) => {
  const { request, signup } = await setup(t);
  const catalog = (await request('/shop/products')).body.data;
  assert.equal(catalog.items.length, 8);
  assert.equal(catalog.nextCursor, null);
  assert.equal(catalog.items[0].name, '아이스 아메리카노');
  assert.equal(catalog.items[0].imageUrl, '/shop/iced-americano.jpg');
  assert.equal((await request('/coupons')).status, 401);
  const { cookie } = await signup('카탈로그');
  assert.deepEqual((await request('/coupons', { cookie })).body.data, { items: [], nextCursor: null });
  assert.deepEqual((await request('/usage-records', { cookie })).body.data, { items: [], nextCursor: null });
});

test('concurrent redemption retries charge once and preserve product snapshots and ownership', integrationTestOptions, async (t) => {
  const { pool, request, signup, product } = await setup(t);
  const { cookie } = await signup('교환회원');
  const firstProduct = await product();
  const secondProduct = await product(800);
  const key = randomUUID();
  const results = await Promise.all([1, 2, 3].map(() => request('/redemptions', {
    cookie, method: 'POST', key, body: { productId: firstProduct.id },
  })));
  for (const result of results) { assert.equal(result.status, 201); assert.deepEqual(result.body, results[0].body); }
  const data = results[0].body.data;
  assert.equal(data.pointBalance, 3800);
  assert.equal(data.transaction.amount, -1200);
  assert.equal(data.coupon.isDemo, true);
  assert.match(data.coupon.displayCode, /^DEMO-/);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM redemptions')).rows[0].count, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM demo_coupons')).rows[0].count, 1);
  const conflict = await request('/redemptions', { cookie, method: 'POST', key, body: { productId: secondProduct.id } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  await pool.query("UPDATE shop_products SET name='변경상품',price_points=1900 WHERE id=$1", [firstProduct.id]);
  const restored = await request(`/redemptions/${data.redemption.id}`, { cookie });
  assert.equal(restored.body.data.redemption.productNameSnapshot, '검수상품');
  assert.equal(restored.body.data.coupon.pricePoints, 1200);
  const other = await signup('다른교환회원');
  assert.equal((await request(`/redemptions/${data.redemption.id}`, { cookie: other.cookie })).status, 404);
  assert.equal((await request(`/coupons/${data.coupon.id}`, { cookie: other.cookie })).status, 404);
});

test('different concurrent purchases cannot overspend and history matches the remaining balance', integrationTestOptions, async (t) => {
  const { pool, request, signup, product } = await setup(t);
  const { cookie } = await signup('동시교환');
  const item = await product(2000);
  const results = await Promise.all(Array.from({ length: 4 }, () => request('/redemptions', {
    cookie, method: 'POST', key: randomUUID(), body: { productId: item.id },
  })));
  assert.equal(results.filter((response) => response.status === 201).length, 2);
  assert.equal(results.filter((response) => response.body.error?.code === 'INSUFFICIENT_POINTS').length, 2);
  assert.equal((await request('/points', { cookie })).body.data.balance, 1000);
  assert.equal((await pool.query('SELECT sum(amount)::int AS total FROM point_transactions')).rows[0].total, 1000);
  assert.equal((await request('/coupons', { cookie })).body.data.items.length, 2);
});

test('catalog cursor follows sort order and rejects invalid pagination', integrationTestOptions, async (t) => {
  const { request, product } = await setup(t);
  await product(100, -10); await product(200, -30); await product(300, -20);
  const prices = [];
  let cursor = null;
  do {
    const result = await request(`/shop/products?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(result.status, 200);
    prices.push(result.body.data.items[0].pricePoints);
    cursor = result.body.data.nextCursor;
  } while (cursor);
  assert.deepEqual(prices, [200, 300, 100, 2000, 2600, 1800, 1200, 1500, 1000, 2000, 5000]);
  assert.equal((await request('/shop/products?limit=0')).status, 400);
  assert.equal((await request('/shop/products?cursor=invalid')).status, 400);
});
