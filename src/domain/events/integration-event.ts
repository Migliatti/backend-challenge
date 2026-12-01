import { randomUUID } from 'node:crypto';
import type { Money, MoneyJSON } from '../money/money';
import type { Wallet } from '../wallet/wallet';
import { WagerTransactionStatus, type WagerTransaction } from '../wallet/wager-transaction';
import type { LedgerDirection, WalletLedgerEntry } from '../wallet/wallet-ledger-entry';

/** Stable JSON money representation (decimal string), never a Money instance. */
export type MoneyProps = MoneyJSON;
const props = (m: Money): MoneyProps => m.toJSON();

export interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  data: T;
}

export interface IntegrationEventEnvelope<T = unknown> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: T;
}

export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(p: IntegrationEventProps<T>) {
    this.eventId = p.eventId;
    this.aggregateId = p.aggregateId;
    this.correlationId = p.correlationId;
    this.causationId = p.causationId;
    this.occurredAt = p.occurredAt;
    this.data = Object.freeze({ ...p.data });
  }

  toJSON(): IntegrationEventEnvelope<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId !== undefined ? { causationId: this.causationId } : {}),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data as T,
    };
  }
}

export interface EventContext {
  correlationId: string;
  at: Date;
  newId?: () => string;
}

const base = <T>(aggregateId: string, causationId: string, ctx: EventContext, data: T): IntegrationEventProps<T> => ({
  eventId: (ctx.newId ?? randomUUID)(),
  aggregateId,
  correlationId: ctx.correlationId,
  causationId,
  occurredAt: ctx.at,
  data,
});

export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceTransactionId?: string;
  balance: MoneyProps;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed' as const;
  readonly version = 1 as const;

  static from(tx: WagerTransaction, wallet: Wallet, ctx: EventContext): WagerTransactionProcessed {
    return new WagerTransactionProcessed(
      base(tx.id, tx.id, ctx, {
        transactionId: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
        walletId: tx.walletId, playerId: tx.playerId, roundId: tx.roundId, gameId: tx.gameId, kind: tx.kind,
        money: props(tx.money),
        ...(tx.referenceTransactionId ? { referenceTransactionId: tx.referenceTransactionId } : {}),
        balance: props(wallet.balance),
      }),
    );
  }
}

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: string;
  money: MoneyProps;
  failureCode: string;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected' as const;
  readonly version = 1 as const;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    return new WagerTransactionRejected(
      base(tx.id, tx.id, ctx, {
        transactionId: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
        walletId: tx.walletId, playerId: tx.playerId, kind: tx.kind, money: props(tx.money),
        failureCode: String(tx.failureCode),
      }),
    );
  }
}

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  referenceExternalTransactionId: string;
  walletId: string;
  playerId: string;
  kind: string;
  money: MoneyProps;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference' as const;
  readonly version = 1 as const;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference(
      base(tx.id, tx.id, ctx, {
        transactionId: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
        referenceExternalTransactionId: String(tx.referenceExternalTransactionId), walletId: tx.walletId,
        playerId: tx.playerId, kind: tx.kind, money: props(tx.money),
      }),
    );
  }
}

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged' as const;
  readonly version = 1 as const;

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged(
      base(wallet.id, entry.transactionId, ctx, {
        walletId: wallet.id, transactionId: entry.transactionId, direction: entry.direction,
        money: props(entry.money), balanceBefore: props(entry.balanceBefore), balanceAfter: props(entry.balanceAfter),
        walletVersion: wallet.version,
      }),
    );
  }
}

/**
 * Events for a terminal transaction: Processed (+ WalletBalanceChanged only when
 * a ledger entry moved the balance), Rejected, or PendingReference. PENDING emits nothing.
 */
export function eventsForTransaction(
  tx: WagerTransaction,
  wallet: Wallet,
  entry: WalletLedgerEntry | undefined,
  ctx: EventContext,
): IntegrationEvent<unknown>[] {
  if (tx.status === WagerTransactionStatus.Rejected) return [WagerTransactionRejected.from(tx, ctx)];
  if (tx.status === WagerTransactionStatus.PendingReference) return [WagerTransactionPendingReference.from(tx, ctx)];
  if (tx.status !== WagerTransactionStatus.Processed) return [];
  const events: IntegrationEvent<unknown>[] = [WagerTransactionProcessed.from(tx, wallet, ctx)];
  if (entry && !entry.balanceBefore.equals(entry.balanceAfter)) events.push(WalletBalanceChanged.from(wallet, entry, ctx));
  return events;
}
