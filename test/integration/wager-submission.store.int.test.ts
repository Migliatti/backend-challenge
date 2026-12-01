import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { PostgresWagerSubmissionStore } from '../../src/infrastructure/wagering/wager-submission.store';
import type { SubmissionDecision } from '../../src/application/wagering/wager-submission';
import { applyTransaction } from '../../src/domain/wagering/apply-transaction';
import { Money } from '../../src/domain/money/money';
import {
  WagerTransaction, WagerTransactionKind, WagerTransactionStatus,
} from '../../src/domain/wallet/wager-transaction';
import { FailureCode, WageringError } from '../../src/domain/wagering/failure-code';
import {
  assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet,
} from '../harness';

/**
 * Contract of the Postgres adapter of the Wager Submission store: what each port method writes and what it
 * returns. The use case is tested against the in-memory store defined in
 * src/application/wagering/wager-submission.test.ts; this file pins the Postgres adapter to the same port semantics.
 */
const config = { ...testConfig(), outboxPollMs: 0 };
const NOW = new Date('2026-12-01T12:00:00Z');
let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(config);
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);
const store = () => new PostgresWagerSubmissionStore(orm, testConfig().wagerLockTimeoutMs);

/** The decision the use case makes for a BET, without the use case. */
const decideBet: SubmissionDecision = (ctx) => {
  if (!ctx.wallet) {
    ctx.transaction.reject(FailureCode.WalletNotFound, NOW);
    return {};
  }
  return { entry: applyTransaction(ctx.wallet, ctx.transaction, { at: NOW, ...ctx.reversal }).entry };
};

function bet(w: TestWallet, over: { key?: string; ext?: string; amount?: string; walletId?: string } = {}): WagerTransaction {
  const ext = over.ext ?? randomUUID();
  return WagerTransaction.create({
    id: randomUUID(), providerId: 'provider-a', externalTransactionId: ext,
    idempotencyKey: over.key ?? `provider-a:${ext}`, payloadHash: 'sha256:contract',
    walletId: over.walletId ?? w.walletId, playerId: w.playerId, roundId: 'r', gameId: 'g',
    kind: WagerTransactionKind.Bet, money: Money.from(over.amount ?? '10.00', 'BRL'), createdAt: NOW,
  });
}

describe('PostgresWagerSubmissionStore: apply', () => {
  test('writes the transaction, its ledger entry and the wallet, and returns the balance after', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    const written = await store().apply(tx, NOW, 'http', decideBet);
    expect(written?.balance?.toString()).toBe('90.00');
    const [row] = await sql('select status, result_balance_cents from wager_transactions where id = ?', [tx.id]);
    expect(row).toMatchObject({ status: 'PROCESSED', result_balance_cents: '9000' });
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [tx.id])).toHaveLength(1);
  });

  test('a second transaction with the same Idempotency-Key is a duplicate: undefined, and writes nothing', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w, { key: `provider-a:${randomUUID()}` });
    await store().apply(tx, NOW, 'http', decideBet);
    const again = bet(w, { key: tx.idempotencyKey });
    expect(await store().apply(again, NOW, 'http', decideBet)).toBeUndefined();
    expect(await sql('select 1 from wager_transactions where id = ?', [again.id])).toHaveLength(0);
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [again.id])).toHaveLength(0);
    const [wallet] = await sql('select balance_cents from wallets where id = ?', [w.walletId]);
    expect(String(wallet!.balance_cents)).toBe('9000');
  });

  test('an inbox message already applied is a duplicate, whatever the transaction', async () => {
    const w = await createTestWallet(app);
    const inbox = { consumerName: 'contract-test', messageId: randomUUID() };
    await store().apply(bet(w), NOW, 'sqs', decideBet, inbox);
    const refused: SubmissionDecision = () => {
      throw new Error('the decision must not run for a duplicate message');
    };
    expect(await store().apply(bet(w), NOW, 'sqs', refused, inbox)).toBeUndefined();
  });
});

describe('PostgresWagerSubmissionStore: findOriginal', () => {
  test('finds nothing for a key and external id never seen', async () => {
    expect(await store().findOriginal(bet({ walletId: randomUUID(), playerId: randomUUID(), currency: 'BRL' }))).toBeUndefined();
  });

  test('finds the original by external id under the same provider, even with another key', async () => {
    const w = await createTestWallet(app);
    const original = bet(w);
    await store().apply(original, NOW, 'http', decideBet);
    const found = await store().findOriginal(bet(w, { ext: original.externalTransactionId, key: `other-${randomUUID()}` }));
    expect(found).toMatchObject({
      transactionId: original.id, status: WagerTransactionStatus.Processed, idempotencyKey: original.idempotencyKey,
      payloadHash: 'sha256:contract', failureCode: undefined,
    });
    expect(found!.resultBalance?.toString()).toBe('90.00');
  });

  test('reports an original still in flight with a null result balance', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    await sql(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, round_id, game_id, kind, amount_cents, currency, status, created_at)
       values (?, 'provider-a', ?, ?, 'sha256:contract', ?, ?, 'r', 'g', 'BET', 1000, 'BRL', 'PENDING', now())`,
      [tx.id, tx.externalTransactionId, tx.idempotencyKey, w.walletId, w.playerId],
    );
    expect((await store().findOriginal(tx))?.resultBalance).toBeNull();
  });
});

describe('PostgresWagerSubmissionStore: recordFailed', () => {
  test('stores the transaction as FAILED with the wallet balance, and no ledger entry', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    tx.fail(FailureCode.PermanentProcessingError, NOW);
    const recorded = await store().recordFailed(tx, NOW);
    expect(recorded?.balance.toString()).toBe('100.00');
    const [row] = await sql('select status, failure_code, processed_at, result_balance_cents from wager_transactions where id = ?', [tx.id]);
    expect(row).toMatchObject({ status: 'FAILED', failure_code: 'PERMANENT_PROCESSING_ERROR', result_balance_cents: '10000' });
    expect(row!.processed_at).not.toBeNull();
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [tx.id])).toHaveLength(0);
  });

  test('writes the inbox row with the message when one is given', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    tx.fail(FailureCode.PermanentProcessingError, NOW);
    const inbox = { consumerName: 'contract-test', messageId: randomUUID() };
    await store().recordFailed(tx, NOW, inbox);
    expect(await sql('select 1 from inbox_messages where message_id = ?', [inbox.messageId])).toHaveLength(1);
  });

  test('is undefined when the transaction already exists', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    await store().apply(tx, NOW, 'http', decideBet);
    const failed = bet(w, { key: tx.idempotencyKey });
    failed.fail(FailureCode.PermanentProcessingError, NOW);
    expect(await store().recordFailed(failed, NOW)).toBeUndefined();
  });

  test('is undefined for a wallet that does not exist, and writes nothing', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w, { walletId: randomUUID() });
    tx.fail(FailureCode.PermanentProcessingError, NOW);
    expect(await store().recordFailed(tx, NOW)).toBeUndefined();
    expect(await sql('select 1 from wager_transactions where id = ?', [tx.id])).toHaveLength(0);
  });
});

describe('PostgresWagerSubmissionStore: classify', () => {
  test('a lock timeout or a lost connection is TEMPORARILY_UNAVAILABLE', () => {
    expect(store().classify({ code: '55P03' }).code).toBe(FailureCode.TemporarilyUnavailable);
    expect(store().classify({ code: '08006' }).code).toBe(FailureCode.TemporarilyUnavailable);
  });

  test('any other database error is PERMANENT_PROCESSING_ERROR', () => {
    expect(store().classify({ code: '23505' }).code).toBe(FailureCode.PermanentProcessingError);
  });

  test('a WageringError is returned as it is', () => {
    const domain = new WageringError(FailureCode.IdempotencyConflict, 'x');
    expect(store().classify(domain)).toBe(domain);
  });
});
