/**
 * Stable, machine-readable failure taxonomy and the single HTTP status map
 * shared by every wagering endpoint (tickets 05-09 reuse this module).
 *
 * Outcome classes (each maps to exactly one HTTP status, so a provider can
 * decide whether to resend without parsing messages):
 *   - PROCESSED             200  applied
 *   - PENDING               202  accepted, not applied yet; poll / resend later
 *   - VALIDATION_ERROR      400  fix the request (key, payload, kind); never persisted
 *   - NOT_FOUND             404  GET for a wallet or transaction that does not exist; never persisted (POST unknown wallet is REJECTED 422)
 *   - IDEMPOTENCY_CONFLICT  409  same key, different payload; do not resend
 *   - BUSINESS_REJECTION    422  persisted as REJECTED; terminal, replays return the same
 *   - PERMANENT_FAILURE     500  persisted as FAILED; terminal
 *   - TEMPORARILY_UNAVAILABLE 503  infrastructure hiccup; safe to resend with the same key (Retry-After sent)
 */
export enum FailureCode {
  // VALIDATION_ERROR: missing or empty Idempotency-Key, invalid payload, kind OPENING, bad cursor
  ValidationError = 'VALIDATION_ERROR',
  // NOT_FOUND
  /**
   * Unknown wallet, or playerId that does not own it. As a transaction outcome it is a business rejection:
   * persisted as REJECTED with a null balance (422 on POST). A GET for a wallet that does not exist raises it
   * with the NOT_FOUND outcome (404), so the code itself is the same on both surfaces.
   */
  WalletNotFound = 'WALLET_NOT_FOUND',
  TransactionNotFound = 'TRANSACTION_NOT_FOUND',
  // IDEMPOTENCY_CONFLICT
  IdempotencyConflict = 'IDEMPOTENCY_CONFLICT',
  // BUSINESS_REJECTION (persisted on the transaction)
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  /** A reference differs in provider, player, wallet, currency or round. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /**
   * The reference has the wrong kind or is not PROCESSED (e.g. REJECTED, PENDING_REFERENCE).
   * REFUND references a BET; ROLLBACK a BET, WIN or REFUND; WIN (with reference) a BET.
   */
  ReferenceKindInvalid = 'REFERENCE_KIND_INVALID',
  /** Reversal amount differs from the reference (partial reversal is out of scope). */
  AmountMismatch = 'AMOUNT_MISMATCH',
  /** The reference already has a PROCESSED reversal (REFUND or ROLLBACK). */
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  /** A reversal would leave the wallet negative (distinct from BET's INSUFFICIENT_FUNDS). */
  ReversalWouldOverdraw = 'REVERSAL_WOULD_OVERDRAW',
  /** The reversal's reference never arrived within the PENDING_REFERENCE retry limit/TTL. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Infrastructure hiccup (connection loss, lock timeout, serialization failure): safe to resend with the same key (503 + Retry-After). */
  TemporarilyUnavailable = 'TEMPORARILY_UNAVAILABLE',
  // PERMANENT_FAILURE
  /** Permanent infrastructure error; the transaction is persisted as FAILED (500). */
  PermanentProcessingError = 'PERMANENT_PROCESSING_ERROR',
}

export enum OutcomeClass {
  Processed = 'PROCESSED',
  Pending = 'PENDING',
  InvalidPayload = 'INVALID_PAYLOAD',
  NotFound = 'NOT_FOUND',
  IdempotencyConflict = 'IDEMPOTENCY_CONFLICT',
  BusinessRejection = 'BUSINESS_REJECTION',
  PermanentFailure = 'PERMANENT_FAILURE',
  TransientFailure = 'TRANSIENT_FAILURE',
}

export const HTTP_STATUS_BY_OUTCOME: Readonly<Record<OutcomeClass, number>> = Object.freeze({
  [OutcomeClass.Processed]: 200,
  [OutcomeClass.Pending]: 202,
  [OutcomeClass.InvalidPayload]: 400,
  [OutcomeClass.NotFound]: 404,
  [OutcomeClass.IdempotencyConflict]: 409,
  [OutcomeClass.BusinessRejection]: 422,
  [OutcomeClass.PermanentFailure]: 500,
  [OutcomeClass.TransientFailure]: 503,
});

export const OUTCOME_BY_FAILURE_CODE: Readonly<Record<FailureCode, OutcomeClass>> = Object.freeze({
  [FailureCode.ValidationError]: OutcomeClass.InvalidPayload,
  [FailureCode.WalletNotFound]: OutcomeClass.BusinessRejection,
  [FailureCode.TransactionNotFound]: OutcomeClass.NotFound,
  [FailureCode.IdempotencyConflict]: OutcomeClass.IdempotencyConflict,
  [FailureCode.InsufficientFunds]: OutcomeClass.BusinessRejection,
  [FailureCode.CurrencyMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceKindInvalid]: OutcomeClass.BusinessRejection,
  [FailureCode.AmountMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceAlreadyReversed]: OutcomeClass.BusinessRejection,
  [FailureCode.ReversalWouldOverdraw]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceNotFound]: OutcomeClass.BusinessRejection,
  [FailureCode.TemporarilyUnavailable]: OutcomeClass.TransientFailure,
  [FailureCode.PermanentProcessingError]: OutcomeClass.PermanentFailure,
});

export const httpStatusForFailure = (code: FailureCode): number =>
  HTTP_STATUS_BY_OUTCOME[OUTCOME_BY_FAILURE_CODE[code]];

/**
 * WALLET_NOT_FOUND hides the balance: the caller may not own the wallet, so the transaction result
 * carries no balance and its stored snapshot stays null. Every other outcome discloses the balance.
 */
export const discloseBalanceFor = (code: FailureCode | null | undefined): boolean =>
  code !== FailureCode.WalletNotFound;

/**
 * Error carrying a FailureCode for outcomes that are not persisted (400/404/409/503).
 * `outcome` defaults to the code's own class; a caller that needs another surface's status
 * (e.g. a GET that finds no wallet: WalletNotFound with OutcomeClass.NotFound) names it explicitly.
 */
export class WageringError extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
    readonly outcome: OutcomeClass = OUTCOME_BY_FAILURE_CODE[code],
  ) {
    super(message);
    this.name = 'WageringError';
  }
  get httpStatus(): number {
    return HTTP_STATUS_BY_OUTCOME[this.outcome];
  }
}
