import { Router } from 'express';
import { userAuth } from '../lib/auth.js';
import { ApiError, asyncHandler, json } from '../lib/http.js';
import { pageRows, parsePage } from '../lib/pagination.js';

function transactionData(row) {
  const titles = { SIGNUP_BONUS: '가입 축하 포인트', SHOP_REDEMPTION: '상품 교환', DISCHARGE_REWARD: '배출 보상 포인트' };
  return {
    id: row.id,
    type: row.type,
    amount: row.amount,
    balanceAfter: row.balance_after,
    title: titles[row.type],
    description: row.description,
    createdAt: row.created_at.toISOString(),
  };
}

export function createPointsRouter({ pool, config }) {
  const router = Router();
  const authenticate = userAuth({ pool, config });

  router.get('/points', authenticate, asyncHandler(async (request, response) => {
    const user = (await pool.query('SELECT point_balance, updated_at FROM users WHERE id = $1', [request.auth.userId])).rows[0];
    json(response, { balance: user.point_balance, updatedAt: user.updated_at.toISOString() });
  }));

  router.get('/point-transactions', authenticate, asyncHandler(async (request, response) => {
    const { limit, cursor } = parsePage(request.query);
    const filter = request.query.type ?? 'all';
    if (!['all', 'earn', 'spend'].includes(filter)) {
      throw new ApiError(400, 'INVALID_REQUEST', '내역 필터를 확인해주세요.');
    }
    const { rows } = await pool.query(`
      SELECT id, type, amount, balance_after, description, created_at,
        created_at::text AS cursor_created_at
      FROM point_transactions
      WHERE user_id = $1
        AND ($2 = 'all' OR ($2 = 'earn' AND amount > 0) OR ($2 = 'spend' AND amount < 0))
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $5
    `, [request.auth.userId, filter, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1]);
    json(response, pageRows(rows, limit, transactionData));
  }));

  return router;
}
