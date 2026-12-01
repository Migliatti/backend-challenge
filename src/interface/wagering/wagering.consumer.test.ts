import { describe, expect, test } from 'bun:test';
import { dispositionFor, parseEnvelope } from './wagering.consumer';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';

const env = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    messageId: 'm-1', type: 'WagerTransactionRequested', occurredAt: '2026-07-29T15:00:00.000Z', data: {}, ...over,
  });

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as WageringError).code;
  }
  return undefined;
};

describe('parseEnvelope (README section 10)', () => {
  test('accepts a valid envelope', () => {
    expect(parseEnvelope(env()).messageId).toBe('m-1');
  });
  test.each([
    [{ type: 'Other' }],
    [{ type: undefined }],
    [{ occurredAt: 'not-a-date' }],
    [{ occurredAt: '2026-13-45T99:00:00Z' }],
    [{ occurredAt: 123 }],
    [{ messageId: '' }],
  ])('rejects %p as VALIDATION_ERROR', (over) => {
    expect(codeOf(() => parseEnvelope(env(over)))).toBe(FailureCode.ValidationError);
  });
  test('malformed JSON throws SyntaxError', () => {
    expect(() => parseEnvelope('{nope')).toThrow(SyntaxError);
  });
});

describe('dispositionFor', () => {
  test('malformed JSON and invalid payload are permanent (DLQ)', () => {
    expect(dispositionFor(new SyntaxError('x'))).toBe('dlq');
    expect(dispositionFor(new WageringError(FailureCode.ValidationError, 'x'))).toBe('dlq');
  });
  test('unclassified errors are transient (retry)', () => {
    expect(dispositionFor(new Error('boom'))).toBe('retry');
    expect(dispositionFor(new WageringError(FailureCode.TemporarilyUnavailable, 'x'))).toBe('retry');
  });
  test('business outcomes are acked', () => {
    expect(dispositionFor(new WageringError(FailureCode.WalletNotFound, 'x'))).toBe('ack');
    expect(dispositionFor(new WageringError(FailureCode.IdempotencyConflict, 'x'))).toBe('ack');
  });
});
