function integer(value, fallback, name, maximum = 65535) {
  const parsed = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}

export function createApiConfig(environment = process.env) {
  const publicAppOrigin = environment.PUBLIC_APP_ORIGIN || 'http://127.0.0.1:5173';
  const origin = new URL(publicAppOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== publicAppOrigin) {
    throw new Error('PUBLIC_APP_ORIGIN must be an HTTP(S) origin without a path.');
  }
  const allowedOrigins = [...new Set([
    publicAppOrigin,
    ...(environment.ALLOWED_ORIGINS || 'http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:4174,http://localhost:4174,http://127.0.0.1:3000,http://localhost:3000').split(',').map((value) => value.trim()).filter(Boolean),
  ])];
  for (const value of allowedOrigins) {
    if (new URL(value).origin !== value) throw new Error('ALLOWED_ORIGINS must contain exact origins.');
  }
  const cookieSecureSetting = environment.COOKIE_SECURE || undefined;
  const cookieSecure = cookieSecureSetting === undefined
    ? origin.protocol === 'https:' : cookieSecureSetting === 'true';
  if (cookieSecureSetting !== undefined && !['true', 'false'].includes(cookieSecureSetting)) {
    throw new Error('COOKIE_SECURE must be true or false.');
  }
  return {
    publicAppOrigin, allowedOrigins, cookieSecure,
    userCookieName: 'poopoint_session', deviceCookieName: 'poopoint_device',
    userSessionMs: integer(environment.USER_SESSION_DAYS, 7, 'USER_SESSION_DAYS', 365) * 86400000,
    deviceSessionMs: integer(environment.DEVICE_SESSION_DAYS, 90, 'DEVICE_SESSION_DAYS', 3650) * 86400000,
    linkMs: integer(environment.DEVICE_LINK_MINUTES, 10, 'DEVICE_LINK_MINUTES', 1440) * 60000,
    enrollmentMs: integer(environment.DEVICE_ENROLLMENT_MINUTES, 10, 'DEVICE_ENROLLMENT_MINUTES', 1440) * 60000,
    authRateLimit: integer(environment.AUTH_RATE_LIMIT_PER_MINUTE, 60, 'AUTH_RATE_LIMIT_PER_MINUTE', 10000),
  };
}

export function loadConfig(environment = process.env) {
  const database = {
    max: 10,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 30000,
    query_timeout: 30000,
  };

  if (environment.DATABASE_URL) {
    database.connectionString = environment.DATABASE_URL;
  } else {
    database.host = environment.PGHOST || '127.0.0.1';
    database.port = integer(environment.PGPORT, 5432, 'PGPORT');
    database.database = environment.PGDATABASE || environment.POSTGRES_DB || 'poopoint';
    database.user = environment.PGUSER || environment.POSTGRES_USER || 'poopoint';
    database.password = environment.PGPASSWORD || environment.POSTGRES_PASSWORD;
    if (!database.password) throw new Error('Set PGPASSWORD or POSTGRES_PASSWORD for the database.');
  }

  return {
    ...createApiConfig(environment),
    host: environment.HOST || '0.0.0.0',
    port: integer(environment.PORT, 3000, 'PORT'),
    database,
  };
}
