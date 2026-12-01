import { OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import { classifyInfraError } from '../wagering/infra-error';

/**
 * How a failure is classified in logs. `transient` may succeed on a retry; `permanent` will not;
 * `client` means the request itself was at fault (validation, unknown id, conflicting key, business
 * rejection), an expected outcome rather than a system fault.
 */
export type ErrorClass = 'transient' | 'permanent' | 'client';

/** Log level of a failure: transient and client failures warn, permanent ones are errors. */
export function levelFor(errorClass: ErrorClass): 'warn' | 'error' {
  return errorClass === 'permanent' ? 'error' : 'warn';
}

export function errorClassOf(err: unknown): ErrorClass {
  if (err instanceof SyntaxError) return 'permanent'; // malformed JSON never becomes valid
  if (err instanceof WageringError) {
    if (err.outcome === OutcomeClass.TransientFailure) return 'transient';
    if (err.outcome === OutcomeClass.PermanentFailure) return 'permanent';
    return 'client';
  }
  return classifyInfraError(err).outcome === OutcomeClass.TransientFailure ? 'transient' : 'permanent';
}
