/**
 * PostgreSQL SQLSTATE codes the app reacts to. This is the single table: error classification
 * (infra-error.ts) and the lock-conflict metric both read it, so they cannot disagree.
 */

/** lock_not_available, deadlock_detected, serialization_failure: another transaction holds or races the row. */
export const LOCK_CONFLICT_CODES: readonly string[] = ['55P03', '40P01', '40001'];

/** Connection exceptions (08), insufficient resources (53) and operator intervention such as a shutdown (57P). */
export const TRANSIENT_SQLSTATE_PREFIXES: readonly string[] = ['08', '53', '57P'];

export function sqlstateOf(err: unknown): string {
  return (err as { code?: string })?.code ?? '';
}

export function isLockConflict(err: unknown): boolean {
  return LOCK_CONFLICT_CODES.includes(sqlstateOf(err));
}

/** Lock conflicts are transient, and so is anything in a transient class. */
export function isTransientSqlstate(code: string): boolean {
  return LOCK_CONFLICT_CODES.includes(code) || TRANSIENT_SQLSTATE_PREFIXES.some((prefix) => code.startsWith(prefix));
}
