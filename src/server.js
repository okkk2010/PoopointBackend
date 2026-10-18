import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';

let pool;
let server;
let stopping = false;

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.info(`Stopping API (${signal}).`);
  const deadline = setTimeout(() => process.exit(1), 10000);
  deadline.unref();
  if (server) {
    server.closeIdleConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  if (pool) await pool.end();
  clearTimeout(deadline);
}

process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });

try {
  const config = loadConfig();
  pool = createPool(config.database);
  const migrations = await migrate(pool);
  console.info('Database migrations ready.', { applied: migrations.applied, total: migrations.total });
  if (!stopping) {
    const app = createApp({ pool, config });
    server = await new Promise((resolve, reject) => {
      const listener = app.listen(config.port, config.host, () => resolve(listener));
      listener.once('error', reject);
    });
    console.info(`POOPOINT API listening on port ${config.port}.`);
  }
} catch (error) {
  // Database drivers can include connection details in messages; log only a code.
  console.error('API startup failed. Check database availability and migration files.', {
    code: error.code || error.name || 'UNKNOWN',
  });
  if (pool) await pool.end();
  process.exitCode = 1;
}
