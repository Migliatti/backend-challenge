import { describe, expect, test } from 'bun:test';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { errorClassOf, levelFor } from './error-class';

describe('errorClassOf', () => {
  test('a transient outcome is transient', () => {
    expect(errorClassOf(new WageringError(FailureCode.TemporarilyUnavailable, 'busy'))).toBe('transient');
  });

  test('a permanent outcome is permanent', () => {
    expect(errorClassOf(new WageringError(FailureCode.PermanentProcessingError, 'x'))).toBe('permanent');
  });

  test('a request the caller got wrong is client', () => {
    expect(errorClassOf(new WageringError(FailureCode.ValidationError, 'bad'))).toBe('client');
    expect(errorClassOf(new WageringError(FailureCode.IdempotencyConflict, 'dup'))).toBe('client');
    expect(errorClassOf(new WageringError(FailureCode.TransactionNotFound, 'none'))).toBe('client');
  });

  test('an unclassified infrastructure error is permanent, a connection error transient', () => {
    expect(errorClassOf(new Error('boom'))).toBe('permanent');
    expect(errorClassOf(Object.assign(new Error('socket'), { code: 'ECONNRESET' }))).toBe('transient');
  });

  test('malformed JSON is permanent', () => {
    expect(errorClassOf(new SyntaxError('Unexpected token'))).toBe('permanent');
  });
});

describe('levelFor', () => {
  test('transient and client errors warn, permanent ones are errors', () => {
    expect(levelFor('transient')).toBe('warn');
    expect(levelFor('client')).toBe('warn');
    expect(levelFor('permanent')).toBe('error');
  });
});
