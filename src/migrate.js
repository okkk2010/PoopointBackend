import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { startupErrorDetails } from './lib/startup-error.js';

let pool;
let stage = 'configuration';
try {
  pool = createPool(loadConfig().database);
  stage = 'database-migration';
  const result = await migrate(pool);
  console.info('Database migrations ready.', result);
} catch (error) {
  console.error('Database migration failed.', startupErrorDetails(stage, error));
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
}
