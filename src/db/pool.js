import pg from 'pg';

export function createPool(databaseConfig) {
  const pool = new pg.Pool(databaseConfig);
  // A disconnected idle connection must not crash the process or expose credentials.
  pool.on('error', (error) => {
    console.error('PostgreSQL idle connection error.', { code: error.code || 'UNKNOWN' });
  });
  return pool;
}
