import { ConfigurationError } from '../config.js';

/** Drivers may put credentials in messages; unwrap only bounded, safe error codes. */
export function startupErrorDetails(stage, error) {
  let code = 'UNKNOWN';
  const seen = new Set();
  const pending = [error];
  while (pending.length && seen.size < 8) {
    const current = pending.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    if (typeof current.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(current.code)) {
      code = current.code;
      break;
    }
    if (current.cause) pending.push(current.cause);
    if (current instanceof AggregateError) pending.push(...current.errors.slice(0, 8));
  }
  const details = { stage, code };
  if (error instanceof ConfigurationError) {
    details.field = error.field;
    details.message = error.message;
  }
  return details;
}
