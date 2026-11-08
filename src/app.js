import express from 'express';
import { randomUUID } from 'node:crypto';
import { createApiConfig } from './config.js';
import { ApiError } from './lib/http.js';
import { requestPolicy } from './lib/request-policy.js';
import { runtimeErrorDetails } from './lib/runtime-error.js';
import { createAuthRouter } from './routes/auth.js';
import { createPointsRouter } from './routes/points.js';
import { createDevicesRouter } from './routes/devices.js';
import { createCommerceRouter } from './routes/commerce.js';
import { createAdminRouter } from './routes/admin.js';

export function createApp({ pool, config: overrides = {} }) {
  const config = { ...createApiConfig(), ...overrides };
  const app = express();
  app.disable('x-powered-by');
  app.use((request, response, next) => {
    request.requestId = randomUUID();
    response.set('X-Request-Id', request.requestId);
    response.set('Cache-Control', 'no-store');
    response.set('Referrer-Policy', 'no-referrer');
    response.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  app.use(requestPolicy(config));
  app.use((request, response, next) => {
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body))) {
      return next(new ApiError(400, 'INVALID_REQUEST', 'JSON 객체로 요청해주세요.'));
    }
    next();
  });

  app.get('/api/health/live', (request, response) => {
    response.json({ data: { status: 'ok' } });
  });

  app.get('/api/health', async (request, response) => {
    try {
      await pool.query('SELECT 1 FROM schema_migrations LIMIT 1');
      response.json({ data: { status: 'ok', database: 'ready' } });
    } catch {
      response.status(503).json({
        error: { code: 'DATABASE_UNAVAILABLE', message: '데이터베이스 연결을 확인할 수 없어요.' },
      });
    }
  });

  app.use('/api/auth', createAuthRouter({ pool, config }));
  app.use('/api/admin', createAdminRouter({ pool, config }));
  app.use('/api', createPointsRouter({ pool, config }));
  app.use('/api', createDevicesRouter({ pool, config }));
  app.use('/api', createCommerceRouter({ pool, config }));

  app.use((request, response) => {
    response.status(404).json({
      error: { code: 'NOT_FOUND', message: '요청한 API를 찾을 수 없어요.' },
    });
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    const invalidJson = error.type === 'entity.parse.failed';
    const tooLarge = error.type === 'entity.too.large';
    const invalidSqlInput = ['22P02', '22007', '22008'].includes(error.code);
    if (error instanceof ApiError) {
      return response.status(error.status).json({ error: { code: error.code, message: error.message,
        ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}) } });
    }
    const status = invalidJson || invalidSqlInput ? 400 : tooLarge ? 413 : 500;
    if (status === 500) {
      const route = request.route?.path ? `${request.baseUrl}${request.route.path}` : 'UNMATCHED';
      console.error('API_REQUEST_FAILED', {
        requestId: request.requestId,
        method: request.method,
        route,
        ...runtimeErrorDetails(error),
      });
    }
    response.status(status).json({
      error: {
        code: invalidJson ? 'INVALID_JSON' : invalidSqlInput ? 'INVALID_REQUEST' : tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR',
        message: invalidJson ? 'JSON 요청 형식을 확인해주세요.'
          : invalidSqlInput ? '요청한 값을 확인해주세요.' : tooLarge ? '요청 크기가 너무 커요.' : '요청을 처리하지 못했어요.',
        ...(status === 500 ? { requestId: request.requestId } : {}),
      },
    });
  });

  return app;
}
