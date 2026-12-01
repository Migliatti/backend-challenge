import { expect, test } from 'bun:test';
import { formatLog } from './logger';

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
