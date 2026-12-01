import { describe, expect, test } from 'bun:test';
import { LOCK_CONFLICT_CODES } from '../database/sqlstate';
import { FailureCode } from '../../domain/wagering/failure-code';
import { classifyInfraError } from './infra-error';

describe('classifyInfraError', () => {
  test('every lock conflict is transient, so the caller retries it', () => {
    for (const code of LOCK_CONFLICT_CODES) {
      expect(classifyInfraError({ code }).code).toBe(FailureCode.TemporarilyUnavailable);
    }
  });

  test('connection and resource failures are transient', () => {
    for (const code of ['08006', '53300', '57P01', 'ECONNREFUSED']) {
      expect(classifyInfraError({ code }).code).toBe(FailureCode.TemporarilyUnavailable);
    }
  });

  test('other database errors are permanent internal errors', () => {
    expect(classifyInfraError({ code: '23505' }).code).toBe(FailureCode.PermanentProcessingError);
    expect(classifyInfraError({ code: '42P01' }).code).toBe(FailureCode.PermanentProcessingError); // undefined_table
    expect(classifyInfraError({ code: '22P02' }).code).toBe(FailureCode.PermanentProcessingError); // invalid_text_representation
    expect(classifyInfraError(new Error('bad sql')).code).toBe(FailureCode.PermanentProcessingError);
  });

  test('lock timeout (55P03) and serialization failure (40001) are transient with their explicit codes', () => {
    expect(classifyInfraError({ code: '55P03' }).code).toBe(FailureCode.TemporarilyUnavailable);
    expect(classifyInfraError({ code: '40001' }).code).toBe(FailureCode.TemporarilyUnavailable);
    expect(classifyInfraError({ code: '08003' }).code).toBe(FailureCode.TemporarilyUnavailable); // connection does not exist
  });
});
