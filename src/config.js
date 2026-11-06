/** Only fixed validation text is safe to include in startup logs. */
export class ConfigurationError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'ConfigurationError';
    this.code = 'CONFIGURATION_INVALID';
    this.field = field;
  }
}

function parseOrigin(value, field, message) {
  try { return new URL(value); }
  catch { throw new ConfigurationError(field, message); }
}

function integer(value, fallback, name, maximum = 65535) {
  const parsed = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new ConfigurationError(name, `${name} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}

export function createApiConfig(environment = process.env) {
  const publicAppOrigin = environment.PUBLIC_APP_ORIGIN || 'http://127.0.0.1:5173';
  const publicOriginMessage = 'PUBLIC_APP_ORIGIN must be an HTTP(S) origin without a path or trailing slash.';
  const origin = parseOrigin(publicAppOrigin, 'PUBLIC_APP_ORIGIN', publicOriginMessage);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== publicAppOrigin) {
    throw new ConfigurationError('PUBLIC_APP_ORIGIN', publicOriginMessage);
  }
  const allowedOrigins = [...new Set([
    publicAppOrigin,
    ...(environment.ALLOWED_ORIGINS || 'http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:4174,http://localhost:4174,http://127.0.0.1:5175,http://localhost:5175,http://127.0.0.1:4175,http://localhost:4175,http://127.0.0.1:3000,http://localhost:3000').split(',').map((value) => value.trim()).filter(Boolean),
  ])];
  for (const value of allowedOrigins) {
    const message = 'ALLOWED_ORIGINS must contain comma-separated HTTP(S) origins without paths or trailing slashes.';
    const allowedOrigin = parseOrigin(value, 'ALLOWED_ORIGINS', message);
    if (!['http:', 'https:'].includes(allowedOrigin.protocol) || allowedOrigin.origin !== value) {
      throw new ConfigurationError('ALLOWED_ORIGINS', message);
    }
  }
  const cookieSecureSetting = environment.COOKIE_SECURE || undefined;
  const cookieSecure = cookieSecureSetting === undefined
    ? origin.protocol === 'https:' : cookieSecureSetting === 'true';
  if (cookieSecureSetting !== undefined && !['true', 'false'].includes(cookieSecureSetting)) {
    throw new ConfigurationError('COOKIE_SECURE', 'COOKIE_SECURE must be true or false.');
  }
  return {
    publicAppOrigin, allowedOrigins, cookieSecure,
    userCookieName: 'poopoint_session', deviceCookieName: 'poopoint_device', adminCookieName: 'poopoint_admin',
    adminSessionMs: integer(environment.ADMIN_SESSION_HOURS, 8, 'ADMIN_SESSION_HOURS', 168) * 3600000,
    userSessionMs: integer(environment.USER_SESSION_DAYS, 7, 'USER_SESSION_DAYS', 365) * 86400000,
    deviceSessionMs: integer(environment.DEVICE_SESSION_DAYS, 90, 'DEVICE_SESSION_DAYS', 3650) * 86400000,
    linkMs: integer(environment.DEVICE_LINK_MINUTES, 10, 'DEVICE_LINK_MINUTES', 1440) * 60000,
    serviceStepMs: integer(environment.DEVICE_SERVICE_STEP_SECONDS, 5, 'DEVICE_SERVICE_STEP_SECONDS', 60) * 1000,
    demoDischargeWeightGrams: integer(environment.DEMO_DISCHARGE_WEIGHT_GRAMS, 350, 'DEMO_DISCHARGE_WEIGHT_GRAMS', 100000),
    enrollmentMs: integer(environment.DEVICE_ENROLLMENT_MINUTES, 10, 'DEVICE_ENROLLMENT_MINUTES', 1440) * 60000,
    authRateLimit: integer(environment.AUTH_RATE_LIMIT_PER_MINUTE, 60, 'AUTH_RATE_LIMIT_PER_MINUTE', 10000),
    adminAuthRateLimit: integer(environment.ADMIN_AUTH_RATE_LIMIT_PER_MINUTE, 10, 'ADMIN_AUTH_RATE_LIMIT_PER_MINUTE', 1000),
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
    if (!database.password) throw new ConfigurationError('PGPASSWORD', 'Set PGPASSWORD or POSTGRES_PASSWORD for the database.');
  }

  return {
    ...createApiConfig(environment),
    host: environment.HOST || '0.0.0.0',
    port: integer(environment.PORT, 3000, 'PORT'),
    database,
  };
}
