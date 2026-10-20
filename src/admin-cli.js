import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { retryableTransaction } from './lib/db.js';
import { adminDto, ADMIN_PERMISSIONS, hashAdminPassword } from './lib/admin-auth.js';

const usage = `Usage: pnpm admin <create|password|role|disable|enable> --username NAME [--role OWNER|OPERATOR|VIEWER] [--password-stdin]
Create requires an explicit role. Passwords require 12 to 256 characters.
For create/password, supply ADMIN_PASSWORD in the environment or pipe one line on stdin.
Passwords are never accepted as command-line arguments. No default account is created.`;

function optionsInput(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!['--username', '--role', '--password-stdin'].includes(key) || Object.hasOwn(options, key)) throw new Error(usage);
    if (key === '--password-stdin') options[key] = true;
    else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(usage);
      options[key] = value;
    }
  }
  return options;
}

export async function runAdminCommand({ pool, args, password }) {
  const [command, ...raw] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) return { help: usage };
  if (!['create', 'password', 'role', 'disable', 'enable'].includes(command)) throw new Error(usage);
  const options = optionsInput(raw);
  const username = options['--username'];
  if (!username || !/^[A-Za-z0-9_.-]{3,64}$/.test(username)) throw new Error('Provide --username with 3 to 64 letters, digits, underscores, periods or hyphens.');
  const role = options['--role'];
  if (['create', 'role'].includes(command) && !Object.hasOwn(ADMIN_PERMISSIONS, role)) throw new Error('Provide an explicit --role OWNER, OPERATOR or VIEWER.');
  const passwordHash = ['create', 'password'].includes(command) ? await hashAdminPassword(password) : null;
  return retryableTransaction(pool, async (client) => {
    if (command === 'create') {
      const row = (await client.query(`INSERT INTO admin_accounts (username, password_hash, role) VALUES ($1, $2, $3) RETURNING *`, [username, passwordHash, role])).rows[0];
      return { admin: adminDto(row) };
    }
    let row = (await client.query('SELECT * FROM admin_accounts WHERE username = $1 FOR UPDATE', [username])).rows[0];
    if (!row) throw new Error('Administrator account not found.');
    const column = command === 'password' ? 'password_hash' : command === 'role' ? 'role' : 'is_active';
    const value = command === 'password' ? passwordHash : command === 'role' ? role : command === 'enable';
    row = (await client.query(`UPDATE admin_accounts SET ${column} = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING *`, [row.id, value])).rows[0];
    await client.query('UPDATE admin_sessions SET revoked_at = COALESCE(revoked_at, clock_timestamp()) WHERE admin_id = $1', [row.id]);
    return { admin: adminDto(row), active: row.is_active };
  });
}

async function readPassword(forceStdin = false) {
  if (!forceStdin && process.env.ADMIN_PASSWORD !== undefined) return process.env.ADMIN_PASSWORD;
  if (process.stdin.isTTY) throw new Error('Set ADMIN_PASSWORD or pipe the password on stdin; passwords are not accepted as arguments.');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    if (input.length > 1024) throw new Error('Password input is too long.');
  }
  return input.replace(/\r?\n$/, '');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let pool;
  try {
    const args = process.argv.slice(2);
    if (!args.length || ['help', '--help', '-h'].includes(args[0])) console.log(usage);
    else {
      // Validate argument names before touching the database or reading secrets.
      optionsInput(args.slice(1));
      const password = ['create', 'password'].includes(args[0]) ? await readPassword(args.includes('--password-stdin')) : undefined;
      const config = loadConfig();
      pool = createPool(config.database);
      await migrate(pool);
      console.log(JSON.stringify(await runAdminCommand({ pool, args, password }), null, 2));
    }
  } catch (error) {
    console.error(error.code === '23505' ? 'Administrator username already exists.' : !error.code ? error.message : 'Administrator operation failed.');
    process.exitCode = 1;
  } finally { if (pool) await pool.end(); }
}
