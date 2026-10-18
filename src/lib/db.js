import { setTimeout } from 'node:timers/promises';

export async function transaction(pool, operation) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { broken = rollbackError; }
    throw error;
  } finally {
    client.release(broken);
  }
}

export async function retryableTransaction(pool, operation) {
  for (let attempt = 0; ; attempt++) {
    try { return await transaction(pool, operation); }
    catch (error) {
      if (attempt >= 4 || !['40P01', '40001', 'RETRY_TRANSACTION'].includes(error.code)) throw error;
      await setTimeout(10 * (attempt + 1));
    }
  }
}
