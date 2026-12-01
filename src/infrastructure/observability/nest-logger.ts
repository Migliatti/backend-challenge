import type { LoggerService } from '@nestjs/common';
import pino, { type DestinationStream, type Logger } from 'pino';
import { currentLogContext } from './correlation';

/** pino level names, as configured by `LOG_LEVEL`. */
export type LogLevelName = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface LogIdentity {
  /** Process role (api, consumer, outbox, pending-worker). */
  role: string;
  /** Identifies this process among the replicas of its role. */
  instanceId: string;
  level?: LogLevelName;
}

/**
 * Keys whose values never reach a log line, at any depth: monetary fields and request or
 * message bodies. One central rule, so no call site can leak money by accident.
 */
export const REDACTED_KEYS: ReadonlySet<string> = new Set([
  'amount', 'money', 'balance', 'balanceBefore', 'balanceAfter', 'body', 'payload',
]);

const REDACTED = '[Redacted]';
const MAX_DEPTH = 10;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Returns a copy of `value` with every REDACTED_KEYS entry replaced, recursively. */
export function redactSensitive(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = REDACTED_KEYS.has(key) ? REDACTED : redactSensitive(item, depth + 1);
  }
  return out;
}

/**
 * JSON logger for one process. Each line is `{level, time, msg, role, instanceId, ...}`, plus
 * the ids of the running unit of work (correlationId, transactionId, walletId, ...) whenever
 * the line is written inside one. Financial fields are redacted by REDACTED_KEYS.
 */
export function createJsonLogger(identity: LogIdentity, destination?: DestinationStream): Logger {
  return pino(
    {
      level: identity.level ?? 'info',
      base: { role: identity.role, instanceId: identity.instanceId },
      messageKey: 'msg',
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      formatters: {
        level: (label) => ({ level: label }),
        log: (object) => redactSensitive(object) as Record<string, unknown>,
      },
      mixin: () => ({ ...currentLogContext() }),
    },
    destination,
  );
}

/**
 * Nest's LoggerService backed by pino. Nest passes `(message, ...params)` where
 * the last string param is the context and, for errors, the one before it is the stack.
 */
export class PinoLoggerService implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('info', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams, true);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', message, optionalParams, true);
  }

  private write(level: 'info' | 'error' | 'warn' | 'debug' | 'fatal', message: unknown, params: unknown[], withStack = false): void {
    const rest = [...params];
    const fields: Record<string, unknown> = {};
    if (rest.length > 0 && typeof rest[rest.length - 1] === 'string') fields.context = rest.pop();
    if (withStack && rest.length > 0 && typeof rest[0] === 'string') fields.stack = rest.shift();
    const msg = typeof message === 'string' ? message : (JSON.stringify(message) ?? String(message));
    this.logger[level](fields, msg);
  }
}
