import { TERMINAL_STATUSES as DOMAIN_TERMINAL, WagerTransactionStatus } from '../../src/domain/wallet/wager-transaction';

/** The statuses a transaction never leaves: the domain owns the list; widened to compare raw API/SQL strings. */
export const TERMINAL_STATUSES: readonly string[] = DOMAIN_TERMINAL;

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
