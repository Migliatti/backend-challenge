import { describe, expect, test } from 'bun:test';
import { runWithCorrelationId } from './correlation';
import { createJsonLogger, PinoLoggerService } from './nest-logger';

function capture() {
  const lines: string[] = [];
  return {
    lines,
    stream: { write: (chunk: string) => void lines.push(chunk) },
    last: () => JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>,
  };
}

describe('JSON logger', () => {
  test('writes one JSON object per line with level, event and an ISO timestamp', () => {
    const out = capture();
    createJsonLogger(out.stream).info('wallet.created');
    const line = out.last();
    expect(line).toMatchObject({ level: 'info', event: 'wallet.created' });
    const ts = line.ts as string;
    expect(new Date(ts).toISOString()).toBe(ts);
    expect(out.lines).toHaveLength(1);
  });

  test('carries the correlation id of the running request on every line', () => {
    const out = capture();
    const logger = createJsonLogger(out.stream);
    runWithCorrelationId('req-123', () => logger.warn('wager.retry'));
    expect(out.last()).toMatchObject({ level: 'warn', event: 'wager.retry', correlationId: 'req-123' });
  });

  test('has no correlation id outside a request', () => {
    const out = capture();
    createJsonLogger(out.stream).info('boot');
    expect(out.last()).not.toHaveProperty('correlationId');
  });
});

describe('PinoLoggerService (Nest LoggerService)', () => {
  test('log(message, context) emits info with the Nest context', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(out.stream)).log('Nest application successfully started', 'NestApplication');
    expect(out.last()).toMatchObject({
      level: 'info',
      event: 'Nest application successfully started',
      context: 'NestApplication',
    });
  });

  test('error(message, stack, context) keeps the stack and the context', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(out.stream)).error('boom', 'Error: x\n    at y', 'ExceptionsHandler');
    expect(out.last()).toMatchObject({ level: 'error', event: 'boom', stack: 'Error: x\n    at y', context: 'ExceptionsHandler' });
  });

  test('uses the request correlation id for Nest logs too', () => {
    const out = capture();
    const service = new PinoLoggerService(createJsonLogger(out.stream));
    runWithCorrelationId('req-9', () => service.warn('routing', 'Router'));
    expect(out.last()).toMatchObject({ level: 'warn', event: 'routing', context: 'Router', correlationId: 'req-9' });
  });

  test('debug lines are suppressed at the default info level', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(out.stream)).debug('noisy', 'Router');
    expect(out.lines).toHaveLength(0);
  });
});
