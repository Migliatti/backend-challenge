import { describe, expect, test } from 'bun:test';
import { correlationIdFrom, currentLogContext, runWithCorrelationId, setLogContext } from './correlation';

describe('setLogContext', () => {
  test('is a no-op outside a request', () => {
    setLogContext({ walletId: 'w' });
    expect(currentLogContext()).toBeUndefined();
  });

  test('adds ids to the running request and keeps the correlation id', () => {
    runWithCorrelationId('req-1', () => {
      setLogContext({ walletId: 'w-1', providerId: 'p-1', transactionId: undefined });
      expect(currentLogContext()).toEqual({ correlationId: 'req-1', walletId: 'w-1', providerId: 'p-1' });
    });
  });

  test('contexts of concurrent requests do not share ids', async () => {
    const [a, b] = await Promise.all([
      new Promise((resolve) => runWithCorrelationId('a', () => {
        setLogContext({ walletId: 'wa' });
        setTimeout(() => resolve(currentLogContext()), 5);
      })),
      new Promise((resolve) => runWithCorrelationId('b', () => {
        setLogContext({ walletId: 'wb' });
        setTimeout(() => resolve(currentLogContext()), 1);
      })),
    ]);
    expect(a).toEqual({ correlationId: 'a', walletId: 'wa' });
    expect(b).toEqual({ correlationId: 'b', walletId: 'wb' });
  });
});

describe('correlationIdFrom', () => {
  test('reuses a safe caller id and mints one otherwise', () => {
    expect(correlationIdFrom('req-abc.1')).toBe('req-abc.1');
    expect(correlationIdFrom(['first', 'second'])).toBe('first');
    expect(correlationIdFrom('a'.repeat(200))).toMatch(/^[0-9a-f-]{36}$/);
    expect(correlationIdFrom(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
