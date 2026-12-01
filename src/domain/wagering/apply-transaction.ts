import { randomUUID } from 'node:crypto';
import type { Wallet } from '../wallet/wallet';
import { WagerTransactionKind, type WagerTransaction } from '../wallet/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { applyBet } from './apply-bet';
import { FailureCode } from './failure-code';

type Opts = { at: Date; newId?: () => string };

/** Dispatches a PENDING transaction to its kind-specific rule. */
export function applyTransaction(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  switch (tx.kind) {
    case WagerTransactionKind.Bet:
      return applyBet(wallet, tx, opts);
    case WagerTransactionKind.Win:
      return applyWin(wallet, tx, opts);
    case WagerTransactionKind.Loss:
      return applyLoss(wallet, tx, opts);
    default:
      throw new Error(`Unsupported kind: ${tx.kind}`);
  }
}

/** WIN: one CREDIT entry, bumps wallet version. */
export function applyWin(wallet: Wallet, tx: WagerTransaction, opts: Opts): { entry?: WalletLedgerEntry } {
  const code = ownershipViolation(wallet, tx);
  if (code) {
    tx.reject(code, opts.at);
    return {};
  }
  const { before, after } = wallet.applyMovement(LedgerDirection.Credit, tx.money, opts.at);
  const entry = WalletLedgerEntry.create({
    id: (opts.newId ?? randomUUID)(), walletId: wallet.id, transactionId: tx.id, direction: LedgerDirection.Credit,
    money: tx.money, balanceBefore: before, balanceAfter: after, createdAt: opts.at,
  });
  tx.markProcessed(undefined, opts.at);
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
  if (tx.playerId !== wallet.playerId) return FailureCode.PlayerWalletMismatch;
  if (tx.money.currency !== wallet.currency) return FailureCode.CurrencyMismatch;
  return undefined;
}
