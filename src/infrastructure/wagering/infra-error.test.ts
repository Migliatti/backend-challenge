import { describe, expect, test } from 'bun:test';
import { LOCK_CONFLICT_CODES } from '../database/sqlstate';
import { FailureCode } from '../../domain/wagering/failure-code';
import { classifyInfraError } from './infra-error';

describe('classifyInfraError', () => {
  test('every lock conflict is transient, so the caller retries it', () => {
    for (const code of LOCK_CONFLICT_CODES) {
      expect(classifyInfraError({ code }).code).toBe(FailureCode.TransientFailure);
    }
  });

  test('connection and resource failures are transient', () => {
    for (const code of ['08006', '53300', '57P01', 'ECONNREFUSED']) {
      expect(classifyInfraError({ code }).code).toBe(FailureCode.TransientFailure);
    }
  });

  test('other database errors are permanent internal errors', () => {
    expect(classifyInfraError({ code: '23505' }).code).toBe(FailureCode.InternalError);
    expect(classifyInfraError(new Error('bad sql')).code).toBe(FailureCode.InternalError);
  });
});
