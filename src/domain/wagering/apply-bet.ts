import { randomUUID } from 'node:crypto';
import type { Wallet } from '../wallet/wallet';
import type { WagerTransaction } from '../wallet/wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';

/**
 * Applies a PENDING BET to its wallet. Business-rule violations reject the
 * transaction (no balance change, no ledger); success debits the wallet and
 * returns the single DEBIT entry.
 */
export function applyBet(
  wallet: Wallet,
  tx: WagerTransaction,
  opts: { at: Date; newId?: () => string },
): { entry?: WalletLedgerEntry } {
  const reject = (code: FailureCode) => {
    tx.reject(code, opts.at);
    return {};
  };
  if (tx.playerId !== wallet.playerId) return reject(FailureCode.PlayerWalletMismatch);
  if (tx.money.currency !== wallet.currency) return reject(FailureCode.CurrencyMismatch);
  if (wallet.balance.isLessThan(tx.money)) return reject(FailureCode.InsufficientFunds);

  const { before, after } = wallet.applyMovement(LedgerDirection.Debit, tx.money, opts.at);
  const entry = WalletLedgerEntry.create({
    id: (opts.newId ?? randomUUID)(),
    walletId: wallet.id,
    transactionId: tx.id,
    direction: LedgerDirection.Debit,
    money: tx.money,
    balanceBefore: before,
    balanceAfter: after,
    createdAt: opts.at,
  });
  tx.markProcessed(undefined, opts.at);
  return { entry };
}
