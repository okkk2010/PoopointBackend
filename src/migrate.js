import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';

let pool;
try {
  pool = createPool(loadConfig().database);
  const result = await migrate(pool);
  console.info('Database migrations ready.', result);
} catch (error) {
  console.error('Database migration failed.', { code: error.code || error.name || 'UNKNOWN' });
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
}
