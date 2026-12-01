import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { WagerTransaction, WagerTransactionKind } from '../wallet/wager-transaction';
import { applyBet } from '../wagering/apply-bet';
import { eventsForTransaction, WalletBalanceChanged } from './integration-event';
import { OutboxMessage } from './outbox-message';

const at = new Date('2026-11-30T12:00:00Z');
const brl = (a: string) => Money.from(a, 'BRL');
const wallet = (bal: string) =>
  Wallet.rehydrate({ id: 'w1', playerId: 'p1', currency: 'BRL', balance: brl(bal), version: 1, createdAt: at, updatedAt: at });
const bet = (amount: string, kind = WagerTransactionKind.Bet) =>
  WagerTransaction.create({
    id: 't1', providerId: 'prov', externalTransactionId: 'e1', idempotencyKey: 'k', payloadHash: 'h',
    walletId: 'w1', playerId: 'p1', roundId: 'r', gameId: 'g', kind, money: brl(amount), createdAt: at,
  });
const ctx = { correlationId: 'corr', at, newId: () => 'ev' };

describe('integration events', () => {
  test('processed BET emits Processed + WalletBalanceChanged with MoneyProps data', () => {
    const w = wallet('100.00');
    const tx = bet('25.00');
    const { entry } = applyBet(w, tx, { at });
    const events = eventsForTransaction(tx, w, entry, ctx);
    expect(events.map((e) => e.eventType)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    const changed = events[1] as WalletBalanceChanged;
    expect(changed.version).toBe(1);
    expect(changed.toJSON() as unknown).toEqual({
      eventId: 'ev', eventType: 'WalletBalanceChanged', aggregateId: 'w1', correlationId: 'corr', causationId: 't1',
      occurredAt: '2026-11-30T12:00:00.000Z', version: 1,
      data: {
        walletId: 'w1', transactionId: 't1', direction: 'DEBIT', money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' }, balanceAfter: { amount: '75.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
  });

  test('rejected BET emits only Rejected', () => {
    const w = wallet('10.00');
    const tx = bet('25.00');
    const { entry } = applyBet(w, tx, { at });
    const events = eventsForTransaction(tx, w, entry, ctx);
    expect(events.map((e) => e.eventType)).toEqual(['WagerTransactionRejected']);
    expect(events[0]!.toJSON().data).toMatchObject({ failureCode: 'INSUFFICIENT_FUNDS' });
  });

  test('processed without balance change (LOSS) emits only Processed', () => {
    const w = wallet('10.00');
    const tx = bet('5.00', WagerTransactionKind.Loss);
    tx.markProcessed(undefined, at);
    expect(eventsForTransaction(tx, w, undefined, ctx).map((e) => e.eventType)).toEqual(['WagerTransactionProcessed']);
  });
});

describe('OutboxMessage', () => {
  const msg = () => {
    const w = wallet('100.00');
    const tx = bet('1.00');
    const { entry } = applyBet(w, tx, { at });
    return OutboxMessage.enqueue(eventsForTransaction(tx, w, entry, ctx)[0]!);
  };

  test('enqueue is pending, due now, with envelope payload', () => {
    const m = msg();
    expect(m.isPending()).toBe(true);
    expect(m.isDue(at)).toBe(true);
    expect(m.eventType).toBe('WagerTransactionProcessed');
    expect(m.payload.eventId).toBe('ev');
  });

  test('scheduleRetry backs off exponentially; markPublished ends pending', () => {
    const m = msg();
    m.scheduleRetry(at);
    expect(m.attempts).toBe(1);
    expect(m.nextAttemptAt!.getTime() - at.getTime()).toBe(1000);
    m.scheduleRetry(at);
    expect(m.nextAttemptAt!.getTime() - at.getTime()).toBe(2000);
    expect(m.isDue(at)).toBe(false);
    m.markPublished(at);
    expect(m.isPending()).toBe(false);
    expect(m.isDue(new Date(at.getTime() + 1e9))).toBe(false);
  });
});
