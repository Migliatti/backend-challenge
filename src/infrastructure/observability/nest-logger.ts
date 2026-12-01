import type { LoggerService } from '@nestjs/common';
import pino, { type DestinationStream, type Logger } from 'pino';
import { currentCorrelationId } from './correlation';

/**
 * JSON logger for the whole process. Each line is `{ts, level, event, ...}`, the
 * same shape as `log()` in ./logger.ts, plus `correlationId` whenever the line is
 * written inside a request or message.
 */
export function createJsonLogger(destination?: DestinationStream): Logger {
  return pino(
    {
      level: 'info',
      base: null,
      messageKey: 'event',
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      mixin: () => {
        const correlationId = currentCorrelationId();
        return correlationId ? { correlationId } : {};
      },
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
    const event = typeof message === 'string' ? message : (JSON.stringify(message) ?? String(message));
    this.logger[level](fields, event);
  }
}
