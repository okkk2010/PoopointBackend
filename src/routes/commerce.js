import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import { userAuth } from '../lib/auth.js';
import { retryableTransaction } from '../lib/db.js';
import { uuid, hashToken, newToken } from '../lib/security.js';
import { parsePage, pageRows } from '../lib/pagination.js';

const iso = (value) => value == null ? null : new Date(value).toISOString();
const notFound = () => new ApiError(404, 'NOT_FOUND', '요청한 정보를 찾을 수 없어요.');
const productDto = (row) => ({ id: row.id, name: row.name, brand: row.brand,
  pricePoints: row.price_points, imageUrl: row.image_url ?? undefined,
  category: row.category ?? '', description: row.description ?? '', isAvailable: row.is_available });
const couponDto = (row) => ({ id: row.id, productName: row.product_name_snapshot,
  brand: row.brand_snapshot, pricePoints: row.price_points_snapshot, displayCode: row.display_code,
  imageUrl: row.image_url_snapshot, createdAt: iso(row.created_at), expiresAt: iso(row.expires_at),
  status: row.expires_at && new Date(row.expires_at).getTime() <= Date.now() ? 'EXPIRED' : 'ACTIVE', isDemo: true });
const transactionDto = (row) => ({ id: row.id, type: row.type, amount: row.amount,
  balanceAfter: row.balance_after, title: row.type === 'SIGNUP_BONUS' ? '가입 축하 포인트' : '상품 교환',
  description: row.description, createdAt: iso(row.created_at) });
const redemptionDto = (row) => ({ id: row.id, productId: row.product_id,
  productNameSnapshot: row.product_name_snapshot, pricePointsSnapshot: row.price_points_snapshot,
  createdAt: iso(row.created_at) });

async function requireCurrentSession(client, auth) {
  const result = await client.query(`SELECT a.id FROM auth_sessions a JOIN users u ON u.id=a.user_id
    WHERE a.id=$1 AND a.user_id=$2 AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp()
    AND u.status = 'ACTIVE'`, [auth.id, auth.userId]);
  if (!result.rowCount) throw new ApiError(401, 'UNAUTHENTICATED', '로그인 후 이용해주세요.');
}

async function readRedemption(client, userId, redemptionId) {
  const result = await client.query('SELECT * FROM redemptions WHERE id=$1 AND user_id=$2', [redemptionId, userId]);
  if (!result.rowCount) throw notFound();
  const redemption = result.rows[0];
  const coupon = (await client.query('SELECT * FROM demo_coupons WHERE redemption_id=$1 AND user_id=$2', [redemptionId, userId])).rows[0];
  const point = (await client.query('SELECT * FROM point_transactions WHERE redemption_id=$1 AND user_id=$2', [redemptionId, userId])).rows[0];
  const user = (await client.query('SELECT point_balance FROM users WHERE id=$1', [userId])).rows[0];
  if (!coupon || !point || !user) throw notFound();
  return { redemption: redemptionDto(redemption), coupon: couponDto({ ...redemption, ...coupon }),
    transaction: transactionDto(point), pointBalance: user.point_balance };
}

export function createCommerceRouter({ pool, config }) {
  const router = Router();
  const authenticated = userAuth({ pool, config });

  router.get('/shop/products', asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    if (cursor && cursor.sortOrder === undefined) throw new ApiError(400, 'INVALID_REQUEST', '상품 목록 위치를 확인해주세요.');
    const result = await pool.query(`SELECT *, created_at::text AS cursor_created_at FROM shop_products
      WHERE ($1::integer IS NULL OR (sort_order,id) > ($1::integer,$2::uuid))
      ORDER BY sort_order ASC,id ASC LIMIT $3`, [cursor?.sortOrder ?? null, cursor?.id ?? null, limit + 1]);
    json(response, pageRows(result.rows, limit, productDto));
  }));

  router.get('/stations', asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const result = await pool.query(`SELECT *,created_at::text AS cursor_created_at FROM stations
      WHERE ($1::timestamptz IS NULL OR (created_at,id)<($1::timestamptz,$2::uuid))
      ORDER BY created_at DESC,id DESC LIMIT $3`, [cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
    json(response, pageRows(result.rows, limit, stationDto));
  }));
  router.get('/stations/:id', asyncHandler(async (request, response) => {
    if (!uuid(request.params.id)) throw notFound();
    const result = await pool.query('SELECT * FROM stations WHERE id=$1', [request.params.id]);
    if (!result.rowCount) throw notFound();
    json(response, stationDto(result.rows[0]));
  }));

  router.post('/redemptions', authenticated, asyncHandler(async (request, response) => {
    const productId = request.body?.productId;
    const key = request.get('Idempotency-Key');
    if (!uuid(productId) || typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
      throw new ApiError(400, 'INVALID_REQUEST', '상품과 교환 요청 키를 확인해주세요.');
    }
    const requestHash = hashToken(JSON.stringify({ productId }));
    const result = await retryableTransaction(pool, async (client) => {
      const user = (await client.query('SELECT point_balance FROM users WHERE id=$1 FOR UPDATE', [request.auth.userId])).rows[0];
      await requireCurrentSession(client, request.auth);
      const existing = (await client.query(`SELECT * FROM idempotency_records
        WHERE user_id=$1 AND operation='redemption' AND key=$2 FOR UPDATE`, [request.auth.userId, key])).rows[0];
      if (existing) {
        if (existing.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '이 요청 키는 다른 교환에 사용되었어요.');
        if (existing.state !== 'COMPLETED') throw new ApiError(409, 'REQUEST_IN_PROGRESS', '교환을 확인 중이에요. 같은 요청으로 다시 시도해주세요.');
        return { body: existing.response_body, status: existing.response_status };
      }
      const product = (await client.query('SELECT * FROM shop_products WHERE id=$1 FOR SHARE', [productId])).rows[0];
      if (!product?.is_available || product.price_points <= 0) throw new ApiError(409, 'PRODUCT_UNAVAILABLE', '현재 교환할 수 없는 상품이에요.');
      if (!user || user.point_balance < product.price_points) throw new ApiError(409, 'INSUFFICIENT_POINTS', '포인트가 부족해요.');
      await client.query(`INSERT INTO idempotency_records(user_id,operation,key,request_hash,state,expires_at)
        VALUES($1,'redemption',$2,$3,'PROCESSING',now()+interval '24 hours')`, [request.auth.userId, key, requestHash]);
      const updated = (await client.query(`UPDATE users SET point_balance=point_balance-$2,
        updated_at=GREATEST(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
        WHERE id=$1 AND point_balance >= $2 RETURNING point_balance`, [request.auth.userId, product.price_points])).rows[0];
      if (!updated) throw new ApiError(409, 'INSUFFICIENT_POINTS', '포인트가 부족해요.');
      const redemptionId = randomUUID();
      await client.query(`INSERT INTO redemptions(id,user_id,product_id,product_name_snapshot,brand_snapshot,price_points_snapshot)
        VALUES($1,$2,$3,$4,$5,$6)`, [redemptionId, request.auth.userId, product.id, product.name, product.brand, product.price_points]);
      await client.query(`INSERT INTO point_transactions(user_id,type,amount,balance_after,description,event_key,redemption_id)
        VALUES($1,'SHOP_REDEMPTION',$2,$3,$4,$5,$6)`, [request.auth.userId, -product.price_points,
        updated.point_balance, `${product.name} 교환`, `redemption:${redemptionId}`, redemptionId]);
      await client.query(`INSERT INTO demo_coupons(user_id,redemption_id,display_code,image_url_snapshot)
        VALUES($1,$2,$3,$4)`, [request.auth.userId, redemptionId, `DEMO-${newToken()}`, product.image_url]);
      const body = await readRedemption(client, request.auth.userId, redemptionId);
      await client.query(`UPDATE idempotency_records SET state='COMPLETED',response_status=201,response_body=$3
        WHERE user_id=$1 AND operation='redemption' AND key=$2`, [request.auth.userId, key, body]);
      return { body, status: 201 };
    });
    json(response, result.body, result.status);
  }));

  router.get('/redemptions/:id', authenticated, asyncHandler(async (request, response) => {
    if (!uuid(request.params.id)) throw notFound();
    json(response, await readRedemption(pool, request.auth.userId, request.params.id));
  }));

  router.get('/coupons', authenticated, asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const result = await pool.query(`SELECT c.*,r.product_name_snapshot,r.brand_snapshot,r.price_points_snapshot,
      c.created_at::text AS cursor_created_at FROM demo_coupons c JOIN redemptions r ON r.id=c.redemption_id
      WHERE c.user_id=$1 AND ($2::timestamptz IS NULL OR (c.created_at,c.id)<($2::timestamptz,$3::uuid))
      ORDER BY c.created_at DESC,c.id DESC LIMIT $4`, [request.auth.userId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
    json(response, pageRows(result.rows, limit, couponDto));
  }));
  router.get('/coupons/:id', authenticated, asyncHandler(async (request, response) => {
    if (!uuid(request.params.id)) throw notFound();
    const result = await pool.query(`SELECT c.*,r.product_name_snapshot,r.brand_snapshot,r.price_points_snapshot
      FROM demo_coupons c JOIN redemptions r ON r.id=c.redemption_id WHERE c.id=$1 AND c.user_id=$2`, [request.params.id, request.auth.userId]);
    if (!result.rowCount) throw notFound();
    json(response, couponDto(result.rows[0]));
  }));
  router.get('/usage-records', authenticated, asyncHandler(async (request, response) => {
    parsePage(request.query);
    json(response, { items: [], nextCursor: null });
  }));
  router.get('/usage-records/:id', authenticated, (request, response, next) => next(notFound()));
  return router;
}

function stationDto(row) {
  return { id: row.id, name: row.name, address: row.address, region: row.region,
    latitude: row.latitude, longitude: row.longitude, demoStatus: row.demo_status,
    supportsBagPurchase: row.supports_bag_purchase, description: row.description ?? '' };
}
