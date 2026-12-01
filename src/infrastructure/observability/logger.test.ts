import { expect, test } from 'bun:test';
import { runWithCorrelationId } from './correlation';
import { formatLog } from './logger';

test('stamps the running request correlation id when the caller passes none', () => {
  const line = JSON.parse(runWithCorrelationId('req-7', () => formatLog('warn', 'wager.retry', {})));
  expect(line).toMatchObject({ level: 'warn', event: 'wager.retry', correlationId: 'req-7' });
});

test('an explicit correlationId wins over the running request', () => {
  const line = JSON.parse(runWithCorrelationId('req-7', () => formatLog('info', 'e', { correlationId: 'idem-key' })));
  expect(line.correlationId).toBe('idem-key');
});

test('emits JSON with correlation fields only, dropping financial payloads', () => {
  const line = JSON.parse(formatLog('info', 'wager.processed', {
    correlationId: 'c', messageId: 'm', transactionId: 't', walletId: 'w', providerId: 'p',
    money: { amount: '25.00', currency: 'BRL' }, balance: '75.00', body: { x: 1 },
  } as any));
  expect(line).toMatchObject({ level: 'info', event: 'wager.processed', correlationId: 'c', messageId: 'm',
    transactionId: 't', walletId: 'w', providerId: 'p' });
  expect(typeof line.ts).toBe('string');
  expect(line.money).toBeUndefined();
  expect(line.balance).toBeUndefined();
  expect(line.body).toBeUndefined();
});
