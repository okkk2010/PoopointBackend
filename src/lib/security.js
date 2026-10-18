import { createHash, randomBytes } from 'node:crypto';

export const hashToken = (token) => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');
export const uuid = (value) => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export function readCookie(request, name) {
  for (const item of (request.headers.cookie || '').split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0 || item.slice(0, separator).trim() !== name) continue;
    try { return decodeURIComponent(item.slice(separator + 1).trim()); }
    catch { return null; }
  }
  return null;
}

export function setSessionCookie(response, name, token, { maxAgeMs, path = '/', secure = false }) {
  response.cookie(name, token, { httpOnly: true, sameSite: 'lax', secure, path, maxAge: maxAgeMs });
}

export function clearSessionCookie(response, name, { path = '/', secure = false } = {}) {
  response.clearCookie(name, { httpOnly: true, sameSite: 'lax', secure, path });
}
