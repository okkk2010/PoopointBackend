import { ApiError } from './http.js';

export function requestPolicy(config) {
  const allowed = new Set(config.allowedOrigins);
  const buckets = new Map();
  return (request, response, next) => {
    const origin = request.get('origin');
    if (origin && !allowed.has(origin)) {
      return next(new ApiError(403, 'ORIGIN_NOT_ALLOWED', '허용된 앱에서 다시 요청해주세요.'));
    }
    if (origin) {
      response.set('Access-Control-Allow-Origin', origin);
      response.set('Access-Control-Allow-Credentials', 'true');
      response.vary('Origin');
    }
    if (request.method === 'OPTIONS') {
      response.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS');
      response.set('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
      return response.sendStatus(204);
    }
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)
      && !origin && request.get('sec-fetch-site') === 'cross-site') {
      return next(new ApiError(403, 'ORIGIN_NOT_ALLOWED', '허용된 앱에서 다시 요청해주세요.'));
    }
    const routePath = request.path.toLowerCase().replace(/\/+$/, '');
    if (request.method === 'POST' && /^\/api\/(auth\/(signup|login)|device-auth\/register|admin\/auth\/login)$/.test(routePath)) {
      const key = `${request.ip}:${routePath}`;
      const now = Date.now();
      let bucket = buckets.get(key);
      if (!bucket || now >= bucket.expiresAt) {
        if (buckets.size >= 5000) buckets.delete(buckets.keys().next().value);
        bucket = { count: 0, expiresAt: now + 60000 };
        buckets.set(key, bucket);
      }
      if (++bucket.count > (routePath === '/api/admin/auth/login' ? config.adminAuthRateLimit : config.authRateLimit)) {
        response.set('Retry-After', String(Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000))));
        return next(new ApiError(429, 'RATE_LIMITED', '잠시 후 다시 시도해주세요.'));
      }
    }
    next();
  };
}
