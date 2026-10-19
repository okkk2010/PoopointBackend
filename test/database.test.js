import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { migrate } from '../src/db/migrate.js';
import {
  integrationTestOptions,
  isolatedDatabase,
  migrationDirectory,
} from './helpers/database.js';

test('schema migration is repeatable and retains records across new connections', integrationTestOptions, async (t) => {
  const database = await isolatedDatabase(t);
  let pool = database.pool;
  const initial = await migrate(pool);
  assert.ok(initial.applied.length > 0);

  const user = (await pool.query(`
    INSERT INTO users (nickname, nickname_key, point_balance)
    VALUES ('지속계정', '지속계정', 5000) RETURNING id
  `)).rows[0];
  assert.deepEqual((await migrate(pool)).applied, []);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM shop_products')).rows[0].count, 0);

  pool = await database.reconnect();
  assert.deepEqual((await migrate(pool)).applied, []);
  assert.equal((await pool.query('SELECT point_balance FROM users WHERE id = $1', [user.id])).rows[0].point_balance, 5000);

  const versions = await pool.query('SELECT filename, checksum FROM schema_migrations ORDER BY filename');
  assert.equal(versions.rows.length, initial.total);
  for (const version of versions.rows) assert.match(version.checksum, /^[a-f0-9]{64}$/);
});

test('concurrent startup applies each pending migration once', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  const migrationsDirectory = await migrationDirectory(t, {
    '001_marker.sql': 'CREATE TABLE startup_marker (id integer PRIMARY KEY); INSERT INTO startup_marker VALUES (1);',
    '002_marker.sql': 'INSERT INTO startup_marker VALUES (2);',
  });

  const results = await Promise.all([
    migrate(pool, { migrationsDirectory }),
    migrate(pool, { migrationsDirectory }),
  ]);

  assert.equal(results.reduce((count, result) => count + result.applied.length, 0), 2);
  assert.deepEqual((await pool.query('SELECT id FROM startup_marker ORDER BY id')).rows, [{ id: 1 }, { id: 2 }]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM schema_migrations')).rows[0].count, 2);
});

test('changing an applied migration is rejected before pending SQL executes', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  const migrationsDirectory = await migrationDirectory(t, {
    '001_marker.sql': 'CREATE TABLE checksum_marker (value integer); INSERT INTO checksum_marker VALUES (7);',
  });
  await migrate(pool, { migrationsDirectory });
  await writeFile(join(migrationsDirectory, '001_marker.sql'), 'DROP TABLE checksum_marker;', 'utf8');
  await writeFile(join(migrationsDirectory, '002_pending.sql'), 'CREATE TABLE should_not_exist (id integer);', 'utf8');

  await assert.rejects(migrate(pool, { migrationsDirectory }), /checksum|changed|modified/i);

  assert.deepEqual((await pool.query('SELECT value FROM checksum_marker')).rows, [{ value: 7 }]);
  assert.equal((await pool.query("SELECT to_regclass('should_not_exist') AS relation")).rows[0].relation, null);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM schema_migrations')).rows[0].count, 1);
});

test('a failed pending migration rolls back the entire pending batch', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  const migrationsDirectory = await migrationDirectory(t, {
    '001_original.sql': 'CREATE TABLE original_data (value integer); INSERT INTO original_data VALUES (8);',
  });
  await migrate(pool, { migrationsDirectory });
  await writeFile(join(migrationsDirectory, '002_pending.sql'), 'CREATE TABLE rolled_back (value integer); INSERT INTO original_data VALUES (9);', 'utf8');
  await writeFile(join(migrationsDirectory, '003_failure.sql'), 'SELECT * FROM intentionally_missing_migration_table;', 'utf8');

  await assert.rejects(migrate(pool, { migrationsDirectory }));

  assert.deepEqual((await pool.query('SELECT value FROM original_data')).rows, [{ value: 8 }]);
  assert.equal((await pool.query("SELECT to_regclass('rolled_back') AS relation")).rows[0].relation, null);
  assert.deepEqual((await pool.query('SELECT filename FROM schema_migrations')).rows, [{ filename: '001_original.sql' }]);

  await writeFile(join(migrationsDirectory, '003_failure.sql'), 'INSERT INTO rolled_back VALUES (10);', 'utf8');
  assert.equal((await migrate(pool, { migrationsDirectory })).applied.length, 2);
  assert.deepEqual((await pool.query('SELECT value FROM rolled_back')).rows, [{ value: 10 }]);
});

test('PostgreSQL protects nickname uniqueness, point balances and signup bonuses', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const user = (await pool.query(`
    INSERT INTO users (nickname, nickname_key, point_balance)
    VALUES ('TestUser', 'testuser', 5000) RETURNING id
  `)).rows[0];

  await assert.rejects(pool.query(`
    INSERT INTO users (nickname, nickname_key) VALUES ('TESTUSER', 'testuser')
  `), { code: '23505' });
  await assert.rejects(pool.query('UPDATE users SET point_balance = -1 WHERE id = $1', [user.id]), { code: '23514' });
  await assert.rejects(pool.query(`
    INSERT INTO shop_products (name, brand, price_points) VALUES ('Fixture', 'Test', 0)
  `), { code: '23514' });

  const insertBonus = (event) => pool.query(`
    INSERT INTO point_transactions (user_id, type, amount, balance_after, description, event_key)
    VALUES ($1, 'SIGNUP_BONUS', 5000, 5000, 'Test signup', $2)
  `, [user.id, event]);
  await insertBonus(`signup:${user.id}`);
  await assert.rejects(insertBonus(`another-signup:${user.id}`), { code: '23505' });
  assert.equal((await pool.query('SELECT point_balance FROM users WHERE id = $1', [user.id])).rows[0].point_balance, 5000);
});

test('discharge migration permits only rewards from 20 through 50 and preserves existing point constraints', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const user = (await pool.query(`INSERT INTO users (nickname, nickname_key) VALUES ('RewardUser', 'rewarduser') RETURNING id`)).rows[0];
  const insert = (type, amount, event) => pool.query(`INSERT INTO point_transactions
    (user_id, type, amount, balance_after, description, event_key)
    VALUES ($1, $2, $3, 5000, 'Constraint check', $4)`, [user.id, type, amount, event]);
  await insert('DISCHARGE_REWARD', 20, 'reward-min');
  await insert('DISCHARGE_REWARD', 50, 'reward-max');
  for (const amount of [0, 19, 51, -20]) {
    await assert.rejects(insert('DISCHARGE_REWARD', amount, `invalid-reward:${amount}`), { code: '23514' });
  }
  await assert.rejects(insert('SIGNUP_BONUS', 20, 'invalid-signup'), { code: '23514' });
  await assert.rejects(insert('SHOP_REDEMPTION', -20, 'missing-redemption'), { code: '23514' });
  await assert.rejects(insert('UNKNOWN', 20, 'unknown-type'), { code: '23514' });
  await assert.rejects(insert('DISCHARGE_REWARD', 20, 'reward-min'), { code: '23505' });
});

test('device registration requires a complete valid location and accepts zero coordinates', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const device = (await pool.query(`
    INSERT INTO devices (name, qr_token) VALUES ('Reserved test device', 'location-test-qr') RETURNING id
  `)).rows[0];

  await assert.rejects(pool.query('UPDATE devices SET registered_at = now() WHERE id = $1', [device.id]), { code: '23514' });
  await assert.rejects(pool.query('UPDATE devices SET latitude = 37 WHERE id = $1', [device.id]), { code: '23514' });

  await pool.query(`
    UPDATE devices SET registered_at = now(), latitude = 0, longitude = 0,
      location_captured_at = now(), location_updated_at = now(), location_source = 'DEVICE'
    WHERE id = $1
  `, [device.id]);

  for (const latitude of [91, -91, 'Infinity', 'NaN']) {
    await assert.rejects(pool.query('UPDATE devices SET latitude = $1 WHERE id = $2', [latitude, device.id]), { code: '23514' });
  }
  for (const longitude of [181, -181, 'Infinity', 'NaN']) {
    await assert.rejects(pool.query('UPDATE devices SET longitude = $1 WHERE id = $2', [longitude, device.id]), { code: '23514' });
  }
  for (const accuracy of [-1, 'Infinity', 'NaN']) {
    await assert.rejects(pool.query('UPDATE devices SET location_accuracy_meters = $1 WHERE id = $2', [accuracy, device.id]), { code: '23514' });
  }
  const location = (await pool.query('SELECT station_id, latitude, longitude, is_map_visible FROM devices WHERE id = $1', [device.id])).rows[0];
  assert.deepEqual(location, { station_id: null, latitude: 0, longitude: 0, is_map_visible: true });
});

test('an expired device credential must be revoked before a replacement is stored', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const device = (await pool.query(`
    INSERT INTO devices (name, qr_token) VALUES ('Credential test device', 'credential-test-qr') RETURNING id
  `)).rows[0];
  await pool.query(`
    INSERT INTO device_credentials (device_id, token_hash, created_at, expires_at)
    VALUES ($1, 'expired-credential-hash', now() - interval '2 days', now() - interval '1 day')
  `, [device.id]);

  const replacement = () => pool.query(`
    INSERT INTO device_credentials (device_id, token_hash, expires_at)
    VALUES ($1, 'new-credential-hash', now() + interval '1 day')
  `, [device.id]);
  await assert.rejects(replacement(), { code: '23505' });
  await pool.query('UPDATE device_credentials SET revoked_at = now() WHERE device_id = $1', [device.id]);
  await replacement();
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_credentials WHERE device_id = $1 AND revoked_at IS NULL', [device.id])).rows[0].count, 1);
});

test('device occupancy and connection ownership remain exclusive under concurrent inserts', integrationTestOptions, async (t) => {
  const { pool } = await isolatedDatabase(t);
  await migrate(pool);
  const users = (await pool.query(`
    INSERT INTO users (nickname, nickname_key)
    VALUES ('FirstUser', 'firstuser'), ('OtherUser', 'otheruser'), ('ThirdUser', 'thirduser')
    RETURNING id
  `)).rows;
  const sessions = [];
  for (const [index, user] of users.entries()) {
    sessions.push((await pool.query(`
      INSERT INTO auth_sessions (user_id, token_hash, expires_at)
      VALUES ($1, $2, now() + interval '1 day') RETURNING id
    `, [user.id, `session-hash-${index}`])).rows[0]);
  }
  const devices = (await pool.query(`
    INSERT INTO devices (name, qr_token)
    VALUES ('First device', 'first-test-qr'), ('Other device', 'other-test-qr') RETURNING id
  `)).rows;
  const createLink = (device, user, session) => pool.query(`
    INSERT INTO device_link_sessions (device_id, user_id, auth_session_id, link_expires_at)
    VALUES ($1, $2, $3, now() + interval '10 minutes') RETURNING id
  `, [device.id, user.id, session.id]);

  await assert.rejects(createLink(devices[0], users[2], sessions[0]), { code: '23503' });
  const firstLink = (await createLink(devices[0], users[0], sessions[0])).rows[0];
  const secondLink = (await createLink(devices[0], users[1], sessions[1])).rows[0];
  await assert.rejects(createLink(devices[1], users[0], sessions[0]), { code: '23505' });
  await assert.rejects(pool.query(`
    INSERT INTO device_occupancies (device_id, active_link_id) VALUES ($1, $2)
  `, [devices[1].id, firstLink.id]), { code: '23503' });

  const attempts = await Promise.allSettled([firstLink, secondLink].map((link) => pool.query(`
    INSERT INTO device_occupancies (device_id, active_link_id) VALUES ($1, $2)
  `, [devices[0].id, link.id])));
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  const rejected = attempts.find((attempt) => attempt.status === 'rejected');
  assert.equal(rejected.reason.code, '23505');
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM device_occupancies WHERE device_id = $1', [devices[0].id])).rows[0].count, 1);
});
