import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const defaultMigrationsDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));
// Stable application namespace; transaction-scoped so rollback/disconnect releases it.
const migrationLock = [0x504f4f50, 0x4d494752];

/** Apply immutable SQL migrations atomically before the HTTP server starts. */
export async function migrate(pool, { migrationsDirectory = defaultMigrationsDirectory } = {}) {
  const entries = await readdir(migrationsDirectory, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  if (filenames.length === 0) {
    throw new Error(`No SQL migrations found in ${migrationsDirectory}`);
  }

  const migrations = [];
  for (const filename of filenames) {
    if (!/^\d{3,}_[a-z0-9_-]+\.sql$/.test(filename)) {
      throw new Error(`Invalid migration filename: ${filename}; expected NNN_name.sql`);
    }
    const source = await readFile(path.join(migrationsDirectory, filename));
    migrations.push({
      filename,
      checksum: createHash('sha256').update(source).digest('hex'),
      sql: source.toString('utf8'),
    });
  }

  const client = await pool.connect();
  let transactionStarted = false;
  let releaseError;
  try {
    await client.query('BEGIN');
    transactionStarted = true;
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', migrationLock);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query('SELECT filename, checksum FROM schema_migrations ORDER BY filename');
    const recorded = new Map(rows.map((row) => [row.filename, row.checksum]));
    const available = new Map(migrations.map((migration) => [migration.filename, migration]));

    for (const [filename, checksum] of recorded) {
      const migration = available.get(filename);
      if (!migration) {
        throw new Error(`Applied migration is missing from this build: ${filename}`);
      }
      if (migration.checksum !== checksum) {
        throw new Error(`Applied migration checksum changed: ${filename}; add a new migration instead`);
      }
    }

    const applied = [];
    for (const migration of migrations) {
      if (recorded.has(migration.filename)) continue;
      // New migrations must follow the recorded history; inserting old migrations
      // would produce different schemas on existing and newly created databases.
      if (rows.some((row) => row.filename > migration.filename)) {
        throw new Error(`Pending migration precedes applied history: ${migration.filename}`);
      }
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [migration.filename, migration.checksum],
        );
      } catch (error) {
        throw new Error(`Migration failed: ${migration.filename}`, { cause: error });
      }
      applied.push(migration.filename);
    }

    await client.query('COMMIT');
    transactionStarted = false;
    return { applied, total: migrations.length };
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // A broken connection must never be returned to the pool as healthy.
        releaseError = rollbackError;
      }
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}
