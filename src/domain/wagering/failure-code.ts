/**
 * Stable, machine-readable failure taxonomy and the single HTTP status map
 * shared by every wagering endpoint (tickets 05-09 reuse this module).
 *
 * Outcome classes (each maps to exactly one HTTP status, so a provider can
 * decide whether to resend without parsing messages):
 *   - PROCESSED             200  applied
 *   - PENDING               202  accepted, not applied yet; poll / resend later
 *   - INVALID_PAYLOAD       400  fix the payload; never persisted
 *   - NOT_FOUND             404  referenced resource (wallet, transaction) does not exist; never persisted
 *   - IDEMPOTENCY_CONFLICT  409  same key, different payload; do not resend
 *   - BUSINESS_REJECTION    422  persisted as REJECTED; terminal, replays return the same
 *   - PERMANENT_FAILURE     500  persisted as FAILED; terminal
 *   - TRANSIENT_FAILURE     503  infrastructure hiccup; safe to resend with the same key
 */
export enum FailureCode {
  // INVALID_PAYLOAD
  InvalidPayload = 'INVALID_PAYLOAD',
  MissingIdempotencyKey = 'MISSING_IDEMPOTENCY_KEY',
  KindNotSubmittable = 'KIND_NOT_SUBMITTABLE',
  // NOT_FOUND
  WalletNotFound = 'WALLET_NOT_FOUND',
  TransactionNotFound = 'TRANSACTION_NOT_FOUND',
  // IDEMPOTENCY_CONFLICT
  IdempotencyConflict = 'IDEMPOTENCY_CONFLICT',
  // BUSINESS_REJECTION (persisted on the transaction)
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  PlayerWalletMismatch = 'PLAYER_WALLET_MISMATCH',
  /** REFUND/ROLLBACK reference differs in provider, player, wallet or round. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /** REFUND must reference a BET; ROLLBACK a BET, WIN or REFUND. */
  InvalidReferenceKind = 'INVALID_REFERENCE_KIND',
  /** The referenced transaction is not PROCESSED (e.g. it was REJECTED). */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  /** Reversal amount differs from the reference (partial reversal is out of scope). */
  ReferenceAmountMismatch = 'REFERENCE_AMOUNT_MISMATCH',
  /** The reference was already reversed by the same kind of operation. */
  AlreadyReversed = 'ALREADY_REVERSED',
  /** A reversal would leave the wallet negative (distinct from BET's INSUFFICIENT_FUNDS). */
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  /** The reversal's reference never arrived within the PENDING_REFERENCE retry limit/TTL. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  // TRANSIENT_FAILURE
  TransientFailure = 'TRANSIENT_FAILURE',
  // PERMANENT_FAILURE
  InternalError = 'INTERNAL_ERROR',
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
  [FailureCode.InvalidPayload]: OutcomeClass.InvalidPayload,
  [FailureCode.MissingIdempotencyKey]: OutcomeClass.InvalidPayload,
  [FailureCode.KindNotSubmittable]: OutcomeClass.InvalidPayload,
  [FailureCode.WalletNotFound]: OutcomeClass.NotFound,
  [FailureCode.TransactionNotFound]: OutcomeClass.NotFound,
  [FailureCode.IdempotencyConflict]: OutcomeClass.IdempotencyConflict,
  [FailureCode.InsufficientFunds]: OutcomeClass.BusinessRejection,
  [FailureCode.CurrencyMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.PlayerWalletMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.InvalidReferenceKind]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceNotProcessed]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceAmountMismatch]: OutcomeClass.BusinessRejection,
  [FailureCode.AlreadyReversed]: OutcomeClass.BusinessRejection,
  [FailureCode.ReversalInsufficientFunds]: OutcomeClass.BusinessRejection,
  [FailureCode.ReferenceNotFound]: OutcomeClass.BusinessRejection,
  [FailureCode.TransientFailure]: OutcomeClass.TransientFailure,
  [FailureCode.InternalError]: OutcomeClass.PermanentFailure,
});

export const httpStatusForFailure = (code: FailureCode): number =>
  HTTP_STATUS_BY_OUTCOME[OUTCOME_BY_FAILURE_CODE[code]];

/** Error carrying a FailureCode for outcomes that are not persisted (400/404/409/503). */
export class WageringError extends Error {
  constructor(
    readonly code: FailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'WageringError';
  }
  get httpStatus(): number {
    return httpStatusForFailure(this.code);
  }
}
