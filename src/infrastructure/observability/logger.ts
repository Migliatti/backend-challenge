/**
 * Application log helper. Writes through the process logger (pino, see ./nest-logger.ts), so a
 * line from here has the same shape as a Nest log line: identity, the running unit of work's ids,
 * and central redaction. `createApp` installs the process logger from the config.
 */
import type { Logger } from 'pino';
import { createJsonLogger } from './nest-logger';

export type LogLevel = 'info' | 'warn' | 'error';

/** Extra fields of a line. Monetary and body fields are redacted centrally (REDACTED_KEYS). */
export type LogFields = Record<string, unknown>;

let processLogger: Logger | undefined;

/** Installs the logger every `log()` call writes through. Called once per process by `createApp`. */
export function setProcessLogger(logger: Logger): void {
  processLogger = logger;
}

export function log(level: LogLevel, msg: string, fields: LogFields = {}): void {
  // Only reachable before createApp runs, e.g. in a unit test: a placeholder identity, not a process one.
  processLogger ??= createJsonLogger({ role: 'unconfigured', instanceId: 'unconfigured' });
  processLogger[level](fields, msg);
}
