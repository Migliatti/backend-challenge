import type { Money } from '../../domain/money/money';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { WagerTransaction, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { applyTransaction } from '../../domain/wagering/apply-transaction';
import { FailureCode, WageringError, discloseBalanceFor } from '../../domain/wagering/failure-code';
import { firstRetryAt, type PendingReferencePolicy } from '../../domain/wagering/pending-reference';

/**
 * Wager Submission (see GLOSSARY.md): the use case that applies a parsed wager transaction once, under the
 * provider's Idempotency-Key, and answers every replay with the original result. Replay, the in-flight 503
 * and the FAILED policy are decided here. The adapters only map the result or the error to an HTTP status or
 * an SQS disposition; the store only moves rows.
 */

/** Result of a submission, as the adapters and the provider see it. */
export interface SubmissionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  /** Absent for WALLET_NOT_FOUND: no balance is disclosed for a wallet the caller may not own. */
  balance?: Money;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
}

/** Inbox key for submissions arriving from a queue consumer. */
export interface InboxReceipt {
  consumerName: string;
  messageId: string;
}

/** What a submission's decision sees: the wallet (undefined when it does not exist) and the transaction. */
export interface SubmissionDecisionContext {
  readonly wallet: Wallet | undefined;
  readonly transaction: WagerTransaction;
  /** REFUND/ROLLBACK/WIN: the reference and whether it was already reversed, loaded under the wallet lock. */
  readonly reversal: { reference?: WagerTransaction; alreadyReversed?: boolean };
}

/** What a decision produced: the ledger entry if the balance moved, and the first retry instant if it is pending. */
export interface SubmissionDecisionOutcome {
  entry?: WalletLedgerEntry;
  retryAt?: Date;
}

/** Applies the domain rule to the in-memory objects; the store persists what it leaves behind. */
export type SubmissionDecision = (ctx: SubmissionDecisionContext) => SubmissionDecisionOutcome;

/** The original of a transaction already stored under the same provider's Idempotency-Key or external id. */
export interface StoredSubmission {
  readonly transactionId: string;
  readonly status: WagerTransactionStatus;
  readonly failureCode?: FailureCode;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  /** The balance recorded with the result; null while the original is still in flight, or when none is disclosed. */
  readonly resultBalance: Money | null;
}

/**
 * Persistence port of the use case. The adapter owns SQL, the wallet lock, the inbox and the outbox.
 * Every write it performs is one database transaction; a rolled-back one leaves nothing behind.
 */
export interface WagerSubmissionStore {
  /**
   * Applies a new transaction: locks its wallet, runs `decide`, and writes the transaction, the ledger entry,
   * the wallet and the outbox events. Resolves to undefined when the transaction or the inbox message already
   * exists, and then writes nothing; the caller resolves the original through `findOriginal`. A duplicate found
   * by its key may still run `decide` on in-memory copies before that is noticed, so `decide` must have no effect
   * outside the objects it is given.
   */
  apply(tx: WagerTransaction, now: Date, decide: SubmissionDecision, inbox?: InboxReceipt): Promise<{ balance?: Money } | undefined>;
  /**
   * Records `failed` (already FAILED) in its own transaction, with the wallet's balance and no ledger entry.
   * Resolves to undefined when the wallet is missing or the transaction or inbox message already exists.
   */
  recordFailed(failed: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<{ balance: Money } | undefined>;
  /** The stored transaction with the same provider and either the same Idempotency-Key or external id. */
  findOriginal(tx: WagerTransaction): Promise<StoredSubmission | undefined>;
  /**
   * Classifies an error the store raised, only to decide whether it is a permanent failure (then FAILED is
   * recorded). The classified error is never rethrown: the use case always rethrows the error as it was raised.
   */
  classify(error: unknown): WageringError;
}

/**
 * What the transport adds to a submission, for its own logs and timing. Both fields exist only to keep the
 * adapters' output identical to what they logged before the use case existed; the use case needs neither.
 *   - `transportMessageId`: the queue's MessageId (SQS). A failure is then reported with it as `messageId` and
 *     without a correlationId, which is what the consumer logged, so it joins sqs.retry and sqs.dlq. Absent
 *     (HTTP), a failure is reported under the Idempotency-Key. A success is reported under the envelope's
 *     messageId (`InboxReceipt.messageId`) either way. So one SQS submission can log two ids: the envelope's on
 *     wager.processed and the transport's on wager.failed.
 *   - `startedAt`: when the caller began its work (for HTTP, before parsing). The success duration counts from it,
 *     as the HTTP adapter logged it. Absent, it counts from the call.
 */
export interface SubmissionCall {
  transportMessageId?: string;
  startedAt?: number;
}

/** The fields a log line carries for a submission. `correlationId` is the Idempotency-Key; see SubmissionCall for `messageId`. */
export interface SubmissionTrace {
  correlationId?: string;
  messageId?: string;
}

export interface SubmissionObserver {
  /** A submission resolved to a result: applied, rejected, failed, or a replay of one of these. */
  resolved(result: SubmissionResult, trace: SubmissionTrace & { walletId: string; providerId: string; durationMs: number }): void;
  /** A submission ended in an error. `error` is what was raised, before classification. */
  failed(error: unknown, trace: SubmissionTrace): void;
}

export interface WagerSubmissionSettings {
  readonly pendingPolicy: PendingReferencePolicy;
}

/**
 * Applies a parsed wager transaction. Outcomes:
 *   - applied, or REJECTED by a business rule: a result (200, 202, 422 on the HTTP side)
 *   - a duplicate: the original's result, marked `idempotentReplay`; a different payload under the same key is
 *     IDEMPOTENCY_CONFLICT; an original still in flight is TEMPORARILY_UNAVAILABLE
 *   - a permanent infrastructure error: recorded as FAILED and returned as a result. If the FAILED record cannot
 *     be written either, the original error is rethrown unrecorded (the message may be retried)
 *   - a transient infrastructure error: rethrown as it was raised; nothing is persisted (the adapters answer
 *     503 or retry)
 * Domain outcomes are WageringError. Infrastructure errors are rethrown as they were raised, so the adapters
 * map them as before (HTTP classifies them, the queue retries them, a malformed-JSON SyntaxError goes to the DLQ).
 */
export class WagerSubmission {
  constructor(
    private readonly store: WagerSubmissionStore,
    private readonly observer: SubmissionObserver,
    private readonly settings: WagerSubmissionSettings,
  ) {}

  async submitTransaction(
    tx: WagerTransaction, now: Date, inbox?: InboxReceipt, call: SubmissionCall = {},
  ): Promise<SubmissionResult> {
    const startedAt = call.startedAt ?? performance.now();
    let result: SubmissionResult;
    try {
      result = (await this.attempt(tx, now, inbox)) ?? (await this.resolveDuplicate(tx));
    } catch (err) {
      // Only the transport's own fields, as the adapter logged them: SQS by MessageId, HTTP by Idempotency-Key.
      const failure: SubmissionTrace = 'transportMessageId' in call
        ? { messageId: call.transportMessageId }
        : { correlationId: tx.idempotencyKey };
      this.observer.failed(err, failure);
      throw err;
    }
    this.observer.resolved(result, {
      correlationId: tx.idempotencyKey, messageId: inbox?.messageId, walletId: tx.walletId, providerId: tx.providerId,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return result;
  }

  /** The result of this attempt, or undefined when the transaction is a duplicate. Rethrows what it cannot record. */
  private async attempt(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult | undefined> {
    try {
      return await this.process(tx, now, inbox);
    } catch (err) {
      if (this.store.classify(err).code !== FailureCode.PermanentProcessingError) throw err;
      // README 6.3: the processing transaction has rolled back; FAILED is recorded on its own. If that fails too,
      // the original error goes up unrecorded.
      return this.recordFailed(tx, now, inbox).catch(() => { throw err; });
    }
  }

  private async process(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult | undefined> {
    const written = await this.store.apply(tx, now, this.decide(now), inbox);
    if (!written) return undefined;
    return {
      transactionId: tx.id, status: tx.status, balance: written.balance, failureCode: tx.failureCode,
      idempotentReplay: false,
    };
  }

  /** The domain rule for a new submission. An unknown wallet is REJECTED before anything is written. */
  private decide(now: Date): SubmissionDecision {
    return ({ wallet, transaction, reversal }) => {
      if (!wallet) {
        transaction.reject(FailureCode.WalletNotFound, now);
        return {};
      }
      const { entry } = applyTransaction(wallet, transaction, { at: now, ...reversal });
      const retryAt = transaction.status === WagerTransactionStatus.PendingReference
        ? firstRetryAt(now, this.settings.pendingPolicy) : undefined;
      return { entry, retryAt };
    };
  }

  private async recordFailed(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult | undefined> {
    // Rebuilt from the submitted fields, not from `tx`: the failed processing may have mutated `tx` in memory.
    const failed = WagerTransaction.rehydrate({ ...stateOf(tx), status: WagerTransactionStatus.Pending });
    failed.fail(FailureCode.PermanentProcessingError, now);
    const written = await this.store.recordFailed(failed, now, inbox);
    if (!written) return undefined;
    return {
      transactionId: tx.id, status: failed.status, balance: written.balance, failureCode: failed.failureCode,
      idempotentReplay: false,
    };
  }

  private async resolveDuplicate(tx: WagerTransaction): Promise<SubmissionResult> {
    const original = await this.store.findOriginal(tx);
    if (!original) throw new WageringError(FailureCode.TemporarilyUnavailable, 'Duplicate vanished; retry');
    if (original.idempotencyKey !== tx.idempotencyKey || original.payloadHash !== tx.payloadHash)
      throw new WageringError(FailureCode.IdempotencyConflict, 'Idempotency-Key already used with a different payload');
    const disclosed = discloseBalanceFor(original.failureCode);
    if (original.resultBalance === null && disclosed)
      throw new WageringError(FailureCode.TemporarilyUnavailable, 'Original request still in flight; retry');
    return {
      transactionId: original.transactionId,
      status: original.status,
      balance: disclosed ? original.resultBalance ?? undefined : undefined,
      failureCode: original.failureCode,
      idempotentReplay: true,
    };
  }
}

/** The submitted fields of a transaction, without its status or outcome. */
function stateOf(tx: WagerTransaction) {
  return {
    id: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
    idempotencyKey: tx.idempotencyKey, payloadHash: tx.payloadHash, walletId: tx.walletId, playerId: tx.playerId,
    roundId: tx.roundId, gameId: tx.gameId, kind: tx.kind, money: tx.money,
    referenceExternalTransactionId: tx.referenceExternalTransactionId, createdAt: tx.createdAt,
  };
}
