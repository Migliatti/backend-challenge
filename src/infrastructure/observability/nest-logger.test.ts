import { describe, expect, test } from 'bun:test';
import { runWithCorrelationId, setLogContext } from './correlation';
import { createJsonLogger, PinoLoggerService } from './nest-logger';

const identity = { role: 'api', instanceId: 'api-test-1' };

function capture() {
  const lines: string[] = [];
  return {
    lines,
    stream: { write: (chunk: string) => void lines.push(chunk) },
    last: () => JSON.parse(lines[lines.length - 1] as string) as Record<string, unknown>,
  };
}

describe('JSON logger', () => {
  test('writes one JSON object per line with level, time, msg, role and instanceId', () => {
    const out = capture();
    createJsonLogger(identity, out.stream).info('wallet.created');
    const line = out.last();
    expect(line).toMatchObject({ level: 'info', msg: 'wallet.created', role: 'api', instanceId: 'api-test-1' });
    const time = line.time as string;
    expect(new Date(time).toISOString()).toBe(time);
    expect(out.lines).toHaveLength(1);
  });

  test('carries the correlation id of the running request on every line', () => {
    const out = capture();
    const logger = createJsonLogger(identity, out.stream);
    runWithCorrelationId('req-123', () => logger.warn('wager.retry'));
    expect(out.last()).toMatchObject({ level: 'warn', msg: 'wager.retry', correlationId: 'req-123' });
  });

  test('has no correlation id outside a request', () => {
    const out = capture();
    createJsonLogger(identity, out.stream).info('boot');
    expect(out.last()).not.toHaveProperty('correlationId');
  });

  test('includes the ids set on the running request without passing them per call', () => {
    const out = capture();
    const logger = createJsonLogger(identity, out.stream);
    runWithCorrelationId('req-5', () => {
      setLogContext({ walletId: 'w-1', providerId: 'p-1' });
      logger.info('step.one');
      setLogContext({ transactionId: 't-1' });
      logger.info('step.two');
    });
    expect(out.lines.map((l) => JSON.parse(l))).toMatchObject([
      { msg: 'step.one', correlationId: 'req-5', walletId: 'w-1', providerId: 'p-1' },
      { msg: 'step.two', correlationId: 'req-5', walletId: 'w-1', providerId: 'p-1', transactionId: 't-1' },
    ]);
  });

  test('redacts monetary fields and bodies at any depth, by one central rule', () => {
    const out = capture();
    createJsonLogger(identity, out.stream).info({
      amount: '25.00',
      money: { amount: '25.00', currency: 'BRL' },
      balance: '75.00',
      balanceBefore: '100.00',
      balanceAfter: '75.00',
      body: { playerId: 'p' },
      nested: { deeper: [{ balanceAfter: '1.00', keep: 'yes' }] },
      walletId: 'w-keep',
    }, 'wager.processed');
    const raw = out.lines[0] as string;
    const line = JSON.parse(raw);
    expect(line).toMatchObject({ walletId: 'w-keep', nested: { deeper: [{ keep: 'yes' }] } });
    for (const key of ['amount', 'money', 'balance', 'balanceBefore', 'balanceAfter', 'body']) {
      expect(line[key]).toBe('[Redacted]');
    }
    expect(line.nested.deeper[0].balanceAfter).toBe('[Redacted]');
    expect(raw).not.toContain('25.00');
    expect(raw).not.toContain('75.00');
    expect(raw).not.toContain('100.00');
  });

  test('the level is configurable: lines below it are not written', () => {
    const out = capture();
    const logger = createJsonLogger({ ...identity, level: 'warn' }, out.stream);
    logger.info('quiet');
    logger.warn('loud');
    expect(out.lines.map((l) => JSON.parse(l).msg)).toEqual(['loud']);
  });
});

describe('PinoLoggerService (Nest LoggerService)', () => {
  test('log(message, context) emits info with the Nest context', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(identity, out.stream)).log('Nest application successfully started', 'NestApplication');
    expect(out.last()).toMatchObject({
      level: 'info',
      msg: 'Nest application successfully started',
      context: 'NestApplication',
      role: 'api',
    });
  });

  test('error(message, stack, context) keeps the stack and the context', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(identity, out.stream)).error('boom', 'Error: x\n    at y', 'ExceptionsHandler');
    expect(out.last()).toMatchObject({ level: 'error', msg: 'boom', stack: 'Error: x\n    at y', context: 'ExceptionsHandler' });
  });

  test('uses the request correlation id for Nest logs too', () => {
    const out = capture();
    const service = new PinoLoggerService(createJsonLogger(identity, out.stream));
    runWithCorrelationId('req-9', () => service.warn('routing', 'Router'));
    expect(out.last()).toMatchObject({ level: 'warn', msg: 'routing', context: 'Router', correlationId: 'req-9' });
  });

  test('debug lines are suppressed at the default info level', () => {
    const out = capture();
    new PinoLoggerService(createJsonLogger(identity, out.stream)).debug('noisy', 'Router');
    expect(out.lines).toHaveLength(0);
  });
});
