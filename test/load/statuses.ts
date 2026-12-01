import { WagerTransactionStatus } from '../../src/domain/wallet/wager-transaction';

/**
 * The single list of statuses the load test reads, built from the domain enum. The domain keeps
 * its own terminal set private (wager-transaction.ts, `TERMINAL`); keep the two in step.
 */
export const TERMINAL_STATUSES: readonly string[] = [
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
];

/** Statuses a transaction can still leave: the drain must leave none behind. */
export const OPEN_STATUSES: readonly string[] = [
  WagerTransactionStatus.Pending,
  WagerTransactionStatus.PendingReference,
];

/**
 * The outbox event each terminal status must leave behind, with the transaction as aggregate.
 * FAILED leaves none: the API's failure path (`recordFailed`) does not enqueue an event.
 */
export const TERMINAL_EVENT: Readonly<Record<string, string | null>> = {
  [WagerTransactionStatus.Processed]: 'WagerTransactionProcessed',
  [WagerTransactionStatus.Rejected]: 'WagerTransactionRejected',
  [WagerTransactionStatus.Failed]: null,
};

/** The balance event a PROCESSED transaction leaves when its ledger entry moved money. */
export const BALANCE_EVENT = 'WalletBalanceChanged';
