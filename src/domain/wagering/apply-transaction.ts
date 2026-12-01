import { randomUUID } from 'node:crypto';
import type { Wallet } from '../wallet/wallet';
import { WagerTransactionKind, WagerTransactionStatus, type WagerTransaction } from '../wallet/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { applyBet } from './apply-bet';
import { FailureCode } from './failure-code';

type Opts = {
  at: Date;
  newId?: () => string;
  /** REFUND/ROLLBACK: the transaction resolved by (providerId, referenceExternalTransactionId). */
  reference?: WagerTransaction;
  /** REFUND/ROLLBACK: whether a PROCESSED reversal of any kind (REFUND or ROLLBACK) already exists for the reference. */
  alreadyReversed?: boolean;
};

/** Dispatches a PENDING transaction to its kind-specific rule. */
export function applyTransaction(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  switch (tx.kind) {
    case WagerTransactionKind.Bet:
      return applyBet(wallet, tx, opts);
    case WagerTransactionKind.Win:
      return applyWin(wallet, tx, opts);
    case WagerTransactionKind.Loss:
      return applyLoss(wallet, tx, opts);
    case WagerTransactionKind.Refund:
    case WagerTransactionKind.Rollback:
      return applyReversal(wallet, tx, opts);
    default:
      throw new Error(`Unsupported kind: ${tx.kind}`);
  }
}

/**
 * WIN: one CREDIT entry, bumps wallet version. A WIN that names a reference must
 * point at a PROCESSED BET of the same Round; a missing reference becomes PENDING_REFERENCE.
 */
export function applyWin(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  const code = ownershipViolation(wallet, tx);
  if (code) {
    tx.reject(code, opts.at);
    return {};
  }
  let referenceTransactionId: string | undefined;
  if (tx.referenceExternalTransactionId) {
    if (!opts.reference) {
      tx.markPendingReference();
      return {};
    }
    const violation = referenceViolation(tx, opts.reference, WIN_REFERENCE_KINDS);
    if (violation) {
      tx.reject(violation, opts.at);
      return {};
    }
    referenceTransactionId = opts.reference.id;
  }
  const { before, after } = wallet.applyMovement(LedgerDirection.Credit, tx.money, opts.at);
  const entry = WalletLedgerEntry.create({
    id: (opts.newId ?? randomUUID)(), walletId: wallet.id, transactionId: tx.id, direction: LedgerDirection.Credit,
    money: tx.money, balanceBefore: before, balanceAfter: after, createdAt: opts.at,
  });
  tx.markProcessed(referenceTransactionId, opts.at);
  return { entry };
}

/** LOSS: records the outcome as PROCESSED; no balance, version or ledger change. */
export function applyLoss(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  const code = ownershipViolation(wallet, tx);
  if (code) tx.reject(code, opts.at);
  else tx.markProcessed(undefined, opts.at);
  return {};
}

function ownershipViolation(wallet: Wallet, tx: WagerTransaction): FailureCode | undefined {
  if (tx.playerId !== wallet.playerId) return FailureCode.WalletNotFound;
  if (tx.money.currency !== wallet.currency) return FailureCode.CurrencyMismatch;
  return undefined;
}

const REVERSIBLE: Record<string, ReadonlySet<WagerTransactionKind>> = {
  [WagerTransactionKind.Refund]: new Set([WagerTransactionKind.Bet]),
  [WagerTransactionKind.Rollback]: new Set([WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund]),
};
const WIN_REFERENCE_KINDS: ReadonlySet<WagerTransactionKind> = new Set([WagerTransactionKind.Bet]);

/**
 * Rules every reference must satisfy, whichever kind names it: same provider, player, wallet and
 * Round, same currency (else REFERENCE_MISMATCH), a PROCESSED transaction of an allowed kind
 * (else REFERENCE_KIND_INVALID). Returns the rejection, or undefined when the reference is valid.
 */
function referenceViolation(
  tx: WagerTransaction, ref: WagerTransaction, allowed: ReadonlySet<WagerTransactionKind> | undefined,
): FailureCode | undefined {
  if (ref.providerId !== tx.providerId || ref.playerId !== tx.playerId || ref.walletId !== tx.walletId ||
    ref.roundId !== tx.roundId) return FailureCode.ReferenceMismatch;
  if (ref.money.currency !== tx.money.currency) return FailureCode.ReferenceMismatch;
  if (!allowed?.has(ref.kind) || ref.status !== WagerTransactionStatus.Processed) return FailureCode.ReferenceKindInvalid;
  return undefined;
}
/** Ledger direction each reversible kind originally applied. */
const ORIGINAL_DIRECTION: Partial<Record<WagerTransactionKind, LedgerDirection>> = {
  [WagerTransactionKind.Bet]: LedgerDirection.Debit,
  [WagerTransactionKind.Win]: LedgerDirection.Credit,
  [WagerTransactionKind.Refund]: LedgerDirection.Credit,
};

/**
 * REFUND / ROLLBACK with the reference present: one entry inverting the
 * reference's movement. A missing reference becomes PENDING_REFERENCE
 * (reprocessing is ticket 11).
 */
export function applyReversal(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  const reject = (code: FailureCode) => {
    tx.reject(code, opts.at);
    return {};
  };
  // Ownership and currency are facts of the request itself, so they are judged before the reference
  // is needed: a wrong player or currency is terminal even when the reference has not arrived yet.
  const own = ownershipViolation(wallet, tx);
  if (own) return reject(own);
  const ref = opts.reference;
  if (!ref) {
    tx.markPendingReference();
    return {};
  }
  const violation = referenceViolation(tx, ref, REVERSIBLE[tx.kind]);
  if (violation) return reject(violation);
  if (!ref.money.equals(tx.money)) return reject(FailureCode.AmountMismatch);
  if (opts.alreadyReversed) return reject(FailureCode.ReferenceAlreadyReversed);

  const direction = ORIGINAL_DIRECTION[ref.kind] === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
  if (direction === LedgerDirection.Debit && wallet.balance.isLessThan(tx.money))
    return reject(FailureCode.ReversalWouldOverdraw);
  const { before, after } = wallet.applyMovement(direction, tx.money, opts.at);
  const entry = WalletLedgerEntry.create({
    id: (opts.newId ?? randomUUID)(), walletId: wallet.id, transactionId: tx.id, direction,
    money: tx.money, balanceBefore: before, balanceAfter: after, createdAt: opts.at,
  });
  tx.markProcessed(ref.id, opts.at);
  return { entry };
}
