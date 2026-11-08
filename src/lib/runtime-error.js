const SAFE_CODE = /^[A-Z0-9_]{2,40}$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_]{1,128}$/;

function safe(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/**
 * Return only non-sensitive diagnostics suitable for production logs.
 * Driver messages, SQL, connection strings, request bodies and stack traces are
 * intentionally excluded.
 */
export function runtimeErrorDetails(error) {
  const details = {};
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && typeof current === 'object' && depth < 6 && !seen.has(current); depth++) {
    seen.add(current);
    details.code ??= safe(current.code, SAFE_CODE);
    details.constraint ??= safe(current.constraint, SAFE_IDENTIFIER);
    details.table ??= safe(current.table, SAFE_IDENTIFIER);
    details.column ??= safe(current.column, SAFE_IDENTIFIER);
    details.operation ??= safe(current.operation, SAFE_CODE);
    current = current.cause;
  }
  return {
    code: details.code ?? 'UNKNOWN',
    ...(details.operation ? { operation: details.operation } : {}),
    ...(details.constraint ? { constraint: details.constraint } : {}),
    ...(details.table ? { table: details.table } : {}),
    ...(details.column ? { column: details.column } : {}),
  };
}

export function tagRuntimeError(error, operation) {
  if (error && typeof error === 'object' && !error.operation && SAFE_CODE.test(operation)) {
    error.operation = operation;
  }
  return error;
}
