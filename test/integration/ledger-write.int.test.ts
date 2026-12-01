import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { LedgerWrite, type LedgerContext, type LedgerOutcome } from '../../src/infrastructure/wagering/ledger-write';
import { exec } from '../../src/infrastructure/wagering/wager-persistence';
import { classifyInfraError } from '../../src/infrastructure/wagering/infra-error';
import { WalletRepository } from '../../src/infrastructure/wallets/wallet.repository';
import { Money } from '../../src/domain/money/money';
import { Wallet } from '../../src/domain/wallet/wallet';
import {
  WagerTransaction, WagerTransactionKind, WagerTransactionStatus,
} from '../../src/domain/wallet/wager-transaction';
import { applyTransaction } from '../../src/domain/wagering/apply-transaction';
import { FailureCode } from '../../src/domain/wagering/failure-code';
import { assertLedgerInvariant, startApp, testConfig, type RunningApp } from '../harness';

/**
 * Ledger Write, driven directly (no HTTP, no reprocessor): the decision contract, the single commit of
 * transaction + ledger + versioned wallet + outbox, the inbox and duplicate paths, the unknown-wallet and
 * PENDING_REFERENCE outcomes, and the resolve path with its guard. The per-writer behaviour is covered by the
 * suites that call the repositories; this one pins what the module itself guarantees.
 */
const config = { ...testConfig(), outboxPollMs: 0 };
const LOCK_TIMEOUT_MS = 200;
let app: RunningApp;
let orm: MikroORM;
let ledger: LedgerWrite;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  ledger = new LedgerWrite(orm, config.wagerLockTimeoutMs);
  app = await startApp(config);
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);

interface Wallets { walletId: string; playerId: string }

/** A wallet opened with 100.00 BRL through the repository (version 1, OPENING ledger entry). */
async function openWallet(): Promise<Wallets> {
  const playerId = randomUUID();
  const { wallet, opening } = Wallet.open({ id: randomUUID(), playerId, initialBalance: Money.from('100.00', 'BRL') });
  await new WalletRepository(orm).insert(wallet, opening);
  return { walletId: wallet.id, playerId };
}

/** A transaction for `w` in round-1; `externalTransactionId` defaults to a fresh id. */
function transactionFor(
  w: Wallets, kind: WagerTransactionKind, amount: string, at: Date,
  opts: { externalTransactionId?: string; reference?: string } = {},
): WagerTransaction {
  const ext = opts.externalTransactionId ?? randomUUID();
  return WagerTransaction.create({
    id: randomUUID(), providerId: 'provider-a', externalTransactionId: ext, idempotencyKey: `provider-a:${ext}`,
    payloadHash: `hash-${ext}`, walletId: w.walletId, playerId: w.playerId, roundId: 'round-1', gameId: 'game-1',
    kind, money: Money.from(amount, 'BRL'), referenceExternalTransactionId: opts.reference, createdAt: at,
  });
}

/** The domain rules, with the unknown-wallet rejection the repositories apply before them. */
const rules = (at: Date) => (ctx: LedgerContext): LedgerOutcome => {
  if (!ctx.wallet) {
    ctx.transaction.reject(FailureCode.WalletNotFound, at);
    return {};
  }
  return applyTransaction(ctx.wallet, ctx.transaction, { at, ...ctx.reversal });
};

const transactionRow = async (id: string) => {
  const [row] = await sql('select * from wager_transactions where id = ?', [id]);
  return row;
};
const ledgerEntriesOf = (txId: string) =>
  sql('select direction, amount_cents, balance_before_cents, balance_after_cents from wallet_ledger_entries where transaction_id = ?', [txId]);
const walletRow = async (walletId: string) => {
  const [row] = await sql('select balance_cents, version from wallets where id = ?', [walletId]);
  return { balance: String(row!.balance_cents), version: Number(row!.version) };
};
/** Event types written to the outbox for a transaction (envelope data.transactionId). */
async function eventsOf(txId: string): Promise<string[]> {
  const rows = (await sql(
    `select event_type from outbox_messages where payload->'data'->>'transactionId' = ? order by event_type`, [txId],
  )) as { event_type: string }[];
  return rows.map((r) => r.event_type);
}

/** Holds the wallet row lock in another connection until the returned function is called. */
async function holdWalletLock(walletId: string): Promise<() => void> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const locked = new Promise<void>((resolve, reject) => {
    orm.em.fork().transactional(async (em) => {
      await exec(em, 'select id from wallets where id = ? for update', [walletId]);
      resolve();
      await released;
    }).catch(reject);
  });
  await locked;
  return release;
}

describe('LedgerWrite.submit', () => {
  test('applies the decision in one commit: transaction, ledger entry, versioned wallet and outbox', async () => {
    const at = new Date();
    const w = await openWallet();
    const tx = transactionFor(w, WagerTransactionKind.Bet, '10.00', at);

    const result = await ledger.submit(tx, at, 'http', rules(at));

    expect(result?.transaction).toBe(tx);
    expect(result?.balance?.toString()).toBe('90.00');
    expect(await transactionRow(tx.id)).toMatchObject({ status: 'PROCESSED' });
    expect(String((await transactionRow(tx.id))!.result_balance_cents)).toBe('9000');
    expect(await ledgerEntriesOf(tx.id)).toEqual([
      expect.objectContaining({ direction: 'DEBIT', amount_cents: '1000', balance_before_cents: '10000', balance_after_cents: '9000' }),
    ]);
    // Opening (version 1) plus one debit: the module bumps the version once, and the row is at that version.
    expect(await walletRow(w.walletId)).toEqual({ balance: '9000', version: 2 });
    expect(await eventsOf(tx.id)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('a decision that throws persists nothing, and its error reaches the caller', async () => {
    const at = new Date();
    const w = await openWallet();
    const tx = transactionFor(w, WagerTransactionKind.Bet, '10.00', at);
    const boom = new Error('rule broke');

    await expect(ledger.submit(tx, at, 'http', () => { throw boom; })).rejects.toBe(boom);

    expect(await transactionRow(tx.id)).toBeUndefined();
    expect(await ledgerEntriesOf(tx.id)).toHaveLength(0);
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
    expect(await eventsOf(tx.id)).toHaveLength(0);
  });

  test('a replayed inbox message is not decided or applied again', async () => {
    const at = new Date();
    const w = await openWallet();
    const inbox = { consumerName: 'wagering', messageId: randomUUID() };
    const first = transactionFor(w, WagerTransactionKind.Bet, '10.00', at);
    const redelivered = transactionFor(w, WagerTransactionKind.Bet, '10.00', at);
    let decisions = 0;
    const decide = (ctx: LedgerContext) => { decisions++; return rules(at)(ctx); };

    expect(await ledger.submit(first, at, 'http', decide, inbox)).toBeDefined();
    expect(await ledger.submit(redelivered, at, 'http', decide, inbox)).toBeUndefined();

    expect(decisions).toBe(1);
    expect(await transactionRow(redelivered.id)).toBeUndefined();
    expect(await walletRow(w.walletId)).toEqual({ balance: '9000', version: 2 });
  });

  test('a duplicate transaction (same provider and external id) is resolved by the caller and writes nothing', async () => {
    const at = new Date();
    const w = await openWallet();
    const ext = randomUUID();
    const original = transactionFor(w, WagerTransactionKind.Bet, '10.00', at, { externalTransactionId: ext });
    const duplicate = transactionFor(w, WagerTransactionKind.Bet, '10.00', at, { externalTransactionId: ext });

    expect(await ledger.submit(original, at, 'http', rules(at))).toBeDefined();
    expect(await ledger.submit(duplicate, at, 'http', rules(at))).toBeUndefined();

    expect(await transactionRow(duplicate.id)).toBeUndefined();
    expect(await ledgerEntriesOf(duplicate.id)).toHaveLength(0);
    expect(await walletRow(w.walletId)).toEqual({ balance: '9000', version: 2 });
  });

  test('an unknown wallet is rejected with no balance, no ledger entry and no wallet lock', async () => {
    const at = new Date();
    const ghost: Wallets = { walletId: randomUUID(), playerId: randomUUID() };
    const tx = transactionFor(ghost, WagerTransactionKind.Bet, '10.00', at);
    const seen: (Wallet | undefined)[] = [];

    const result = await ledger.submit(tx, at, 'http', (ctx) => { seen.push(ctx.wallet); return rules(at)(ctx); });

    expect(seen).toEqual([undefined]);
    expect(result?.balance).toBeUndefined();
    expect(result?.transaction.status).toBe(WagerTransactionStatus.Rejected);
    expect(await transactionRow(tx.id)).toMatchObject({
      status: 'REJECTED', failure_code: 'WALLET_NOT_FOUND', result_balance_cents: null,
    });
    expect(await ledgerEntriesOf(tx.id)).toHaveLength(0);
    expect(await eventsOf(tx.id)).toEqual(['WagerTransactionRejected']);
  });

  test('a PENDING_REFERENCE outcome stores the retry instant, emits the pending event and moves no balance', async () => {
    const at = new Date();
    const w = await openWallet();
    const tx = transactionFor(w, WagerTransactionKind.Refund, '10.00', at, { reference: randomUUID() });
    const retryAt = new Date(at.getTime() + 1000);

    await ledger.submit(tx, at, 'http', (ctx) => ({ ...rules(at)(ctx), retryAt }));

    const row = await transactionRow(tx.id);
    expect(row).toMatchObject({ status: 'PENDING_REFERENCE', reference_attempts: 0 });
    expect(new Date(row!.next_reference_attempt_at).getTime()).toBe(retryAt.getTime());
    expect(new Date(row!.pending_reference_since).getTime()).toBe(at.getTime());
    expect(await ledgerEntriesOf(tx.id)).toHaveLength(0);
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
    expect(await eventsOf(tx.id)).toEqual(['WagerTransactionPendingReference']);
  });

  test('a wallet lock held beyond the lock timeout is a transient failure, and nothing is written', async () => {
    const at = new Date();
    const w = await openWallet();
    const tx = transactionFor(w, WagerTransactionKind.Bet, '10.00', at);
    const bounded = new LedgerWrite(orm, LOCK_TIMEOUT_MS);
    const release = await holdWalletLock(w.walletId);

    let failure: unknown;
    try {
      await bounded.submit(tx, at, 'http', rules(at)).catch((err: unknown) => { failure = err; });
    } finally {
      release();
    }

    expect(classifyInfraError(failure).code).toBe(FailureCode.TemporarilyUnavailable);
    expect(await transactionRow(tx.id)).toBeUndefined();
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
  });
});

describe('LedgerWrite.resolve', () => {
  /** A REFUND whose BET (external id `ref`) has not arrived: left PENDING_REFERENCE by its submission. */
  async function pendingRefund(at: Date) {
    const w = await openWallet();
    const ref = randomUUID();
    const refund = transactionFor(w, WagerTransactionKind.Refund, '10.00', at, { reference: ref });
    await ledger.submit(refund, at, 'http', (ctx) => ({ ...rules(at)(ctx), retryAt: new Date(at.getTime() + 1000) }));
    return { w, ref, target: { id: refund.id, walletId: w.walletId } };
  }

  test('a guard that refuses the row leaves it untouched and the decision is not called', async () => {
    const at = new Date();
    const { w, target } = await pendingRefund(at);
    let decisions = 0;

    await ledger.resolve(target, new Date(at.getTime() + 5000), 'worker', () => { decisions++; return {}; }, () => false);

    expect(decisions).toBe(0);
    expect(await transactionRow(target.id)).toMatchObject({ status: 'PENDING_REFERENCE', reference_attempts: 0 });
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
  });

  test('a decision that keeps the row pending only reschedules it: no status change, ledger entry or event', async () => {
    const at = new Date();
    const { w, target } = await pendingRefund(at);
    const later = new Date(at.getTime() + 5000);
    const next = new Date(later.getTime() + 2000);

    await ledger.resolve(target, later, 'worker', (ctx) => ({ retryAt: next, referenceAttempts: ctx.referenceAttempts + 1 }));

    const row = await transactionRow(target.id);
    expect(row).toMatchObject({ status: 'PENDING_REFERENCE', reference_attempts: 1 });
    expect(new Date(row!.next_reference_attempt_at).getTime()).toBe(next.getTime());
    expect(await ledgerEntriesOf(target.id)).toHaveLength(0);
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
    expect(await eventsOf(target.id)).toEqual(['WagerTransactionPendingReference']);
  });

  test('a reference that has arrived settles the row: status, ledger entry, versioned wallet and outbox in one commit', async () => {
    const at = new Date();
    const later = new Date(at.getTime() + 5000);
    const { w, ref, target } = await pendingRefund(at);
    const bet = transactionFor(w, WagerTransactionKind.Bet, '10.00', at, { externalTransactionId: ref });
    await ledger.submit(bet, at, 'http', rules(at));

    await ledger.resolve(target, later, 'worker', (ctx) => rules(later)(ctx));

    expect(await transactionRow(target.id)).toMatchObject({
      status: 'PROCESSED', reference_transaction_id: bet.id, reference_attempts: 0, next_reference_attempt_at: null,
    });
    expect(String((await transactionRow(target.id))!.result_balance_cents)).toBe('10000');
    expect(await ledgerEntriesOf(target.id)).toEqual([
      expect.objectContaining({ direction: 'CREDIT', amount_cents: '1000', balance_before_cents: '9000', balance_after_cents: '10000' }),
    ]);
    // Opening (1) + BET debit (2) + REFUND credit (3).
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 3 });
    // The event of the earlier PENDING_REFERENCE submission stays; the settlement adds its own two.
    expect(await eventsOf(target.id)).toEqual([
      'WagerTransactionPendingReference', 'WagerTransactionProcessed', 'WalletBalanceChanged',
    ]);
  });

  test('a row that is no longer PENDING_REFERENCE is not decided again', async () => {
    const at = new Date();
    const later = new Date(at.getTime() + 5000);
    const { w, ref, target } = await pendingRefund(at);
    await ledger.submit(transactionFor(w, WagerTransactionKind.Bet, '10.00', at, { externalTransactionId: ref }), at, 'http', rules(at));
    await ledger.resolve(target, later, 'worker', (ctx) => rules(later)(ctx));
    let decisions = 0;

    await ledger.resolve(target, new Date(later.getTime() + 1000), 'worker', () => { decisions++; return {}; });

    expect(decisions).toBe(0);
    expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 3 });
  });
});

describe('a reversal that references its own external id', () => {
  // Main inserts the row first, so the reference lookup finds the transaction itself: it is never PROCESSED,
  // and the rule rejects it. The module must do the same, not park it as PENDING_REFERENCE.
  for (const kind of [WagerTransactionKind.Win, WagerTransactionKind.Refund, WagerTransactionKind.Rollback]) {
    test(`${kind}: REJECTED with REFERENCE_KIND_INVALID, and no balance or ledger effect`, async () => {
      const at = new Date();
      const w = await openWallet();
      const ext = randomUUID();
      const tx = transactionFor(w, kind, '10.00', at, { externalTransactionId: ext, reference: ext });

      const result = await ledger.submit(tx, at, 'http', rules(at));

      expect(result?.transaction.status).toBe(WagerTransactionStatus.Rejected);
      expect(result?.transaction.failureCode).toBe(FailureCode.ReferenceKindInvalid);
      expect(await transactionRow(tx.id)).toMatchObject({ status: 'REJECTED', failure_code: 'REFERENCE_KIND_INVALID' });
      expect(await ledgerEntriesOf(tx.id)).toHaveLength(0);
      expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
    });

    test(`${kind} over HTTP: 422 REJECTED REFERENCE_KIND_INVALID, the same answer main gives`, async () => {
      const w = await openWallet();
      const ext = randomUUID();
      const res = await fetch(`${app.url}/wagering/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}` },
        body: JSON.stringify({
          providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
          roundId: 'round-1', gameId: 'game-1', kind, money: { amount: '10.00', currency: 'BRL' },
          referenceExternalTransactionId: ext,
        }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID', idempotentReplay: false });
      expect(await walletRow(w.walletId)).toEqual({ balance: '10000', version: 1 });
    });
  }
});
