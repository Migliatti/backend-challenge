import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { isTransientSqlstate, sqlstateOf } from '../database/sqlstate';

const TRANSIENT_NODE_ERRORS = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'];

/** Connection/serialization/lock problems are transient (503); anything else is a permanent 500. */
export function classifyInfraError(err: unknown): WageringError {
  if (err instanceof WageringError) return err;
  const code = sqlstateOf(err);
  const transient =
    isTransientSqlstate(code) ||
    TRANSIENT_NODE_ERRORS.includes(code) ||
    /timeout|connect/i.test((err as Error)?.message ?? '');
  return transient
    ? new WageringError(FailureCode.TemporarilyUnavailable, 'Temporary infrastructure failure; retry with the same Idempotency-Key')
    : new WageringError(FailureCode.PermanentProcessingError, 'Internal error');
}
