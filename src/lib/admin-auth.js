import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApiError, asyncHandler } from './http.js';
import { hashToken, readCookie } from './security.js';

const scrypt = promisify(scryptCallback);
const reads = ['users:read', 'users:logs:read', 'devices:read'];
export const ADMIN_PERMISSIONS = Object.freeze({
  VIEWER: reads,
  OPERATOR: [...reads, 'users:update', 'devices:update', 'devices:qr', 'devices:enroll'],
  OWNER: [...reads, 'users:update', 'users:withdraw', 'devices:update', 'devices:qr', 'devices:enroll'],
});

export function adminDto(row) {
  return { id: row.id, username: row.username, role: row.role, permissions: [...ADMIN_PERMISSIONS[row.role]] };
}

export async function hashAdminPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new Error('Administrator passwords must contain 12 to 256 characters.');
  }
  const salt = randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${hash.toString('hex')}`;
}

export async function verifyAdminPassword(password, encoded) {
  const [algorithm, salt, encodedHash] = String(encoded).split(':');
  if (algorithm !== 'scrypt' || !/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{128}$/.test(encodedHash || '')) return false;
  const actual = await scrypt(password, salt, 64);
  return timingSafeEqual(actual, Buffer.from(encodedHash, 'hex'));
}

export async function authenticateAdmin(pool, request, { config }) {
  const token = readCookie(request, config.adminCookieName);
  if (!token || token.length > 256) throw new ApiError(401, 'ADMIN_UNAUTHENTICATED', '관리자로 로그인해주세요.');
  const row = (await pool.query(`SELECT a.*, s.id AS session_id FROM admin_sessions s
    JOIN admin_accounts a ON a.id = s.admin_id WHERE s.token_hash = $1
    AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND a.is_active`, [hashToken(token)])).rows[0];
  if (!row) throw new ApiError(401, 'ADMIN_UNAUTHENTICATED', '관리자로 로그인해주세요.');
  request.adminSessionId = row.session_id;
  return adminDto(row);
}

export const adminAuth = ({ pool, config }) => asyncHandler(async (request, response, next) => {
  request.admin = await authenticateAdmin(pool, request, { config });
  next();
});

export const requirePermission = (permission) => (request, response, next) => {
  if (!request.admin?.permissions.includes(permission)) return next(new ApiError(403, 'ADMIN_FORBIDDEN', '이 작업을 수행할 권한이 없어요.'));
  next();
};
