import { FailureCode, WageringError } from '../../domain/wagering/failure-code';

/** Connection/serialization/lock problems are transient (503); anything else is a permanent 500. */
export function classifyInfraError(err: unknown): WageringError {
  if (err instanceof WageringError) return err;
  const code = (err as { code?: string })?.code ?? '';
  const transient =
    /^(08|53|57P|40001|40P01|55P03)/.test(code) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(code) ||
    /timeout|connect/i.test((err as Error)?.message ?? '');
  return transient
    ? new WageringError(FailureCode.TransientFailure, 'Temporary infrastructure failure; retry with the same Idempotency-Key')
    : new WageringError(FailureCode.InternalError, 'Internal error');
}
