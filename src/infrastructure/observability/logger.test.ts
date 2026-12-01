import { beforeEach, expect, test } from 'bun:test';
import { runWithCorrelationId } from './correlation';
import { log, setProcessLogger } from './logger';
import { createJsonLogger } from './nest-logger';

let lines: string[];

beforeEach(() => {
  lines = [];
  setProcessLogger(createJsonLogger({ role: 'consumer', instanceId: 'consumer-1' }, { write: (c: string) => void lines.push(c) }));
});

const last = () => JSON.parse(lines[lines.length - 1] as string);

test('log() writes through the process logger, so the line has the process identity', () => {
  log('warn', 'sqs.retry', { messageId: 'm-1', attempt: 2 });
  expect(last()).toMatchObject({ level: 'warn', msg: 'sqs.retry', messageId: 'm-1', attempt: 2, role: 'consumer', instanceId: 'consumer-1' });
});

test('log() stamps the running request correlation id when the caller passes none', () => {
  runWithCorrelationId('req-7', () => log('info', 'wager.processed', { status: 'PROCESSED' }));
  expect(last()).toMatchObject({ level: 'info', msg: 'wager.processed', correlationId: 'req-7', status: 'PROCESSED' });
});

test('log() redacts financial payloads passed in its fields', () => {
  log('info', 'wager.processed', {
    money: { amount: '25.00', currency: 'BRL' }, balance: '75.00', body: { x: 1 },
  });
  expect(last().money).toBe('[Redacted]');
  expect(last().balance).toBe('[Redacted]');
  expect(last().body).toBe('[Redacted]');
  expect(lines[0]).not.toContain('25.00');
});
