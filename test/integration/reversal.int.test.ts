import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(testConfig());
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const res = await fetch(`${app.url}/wallets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });
  const { id } = await res.json();
  return { walletId: id as string, playerId };
}
type W = { walletId: string; playerId: string };
function body(w: W, kind: string, amount: string, extra: Record<string, unknown> = {}) {
  return {
    providerId: 'provider-a', externalTransactionId: randomUUID(), playerId: w.playerId, walletId: w.walletId,
    roundId: 'round-1', gameId: 'game-1', kind, money: { amount, currency: 'BRL' }, ...extra,
  };
}
const submit = async (b: { externalTransactionId: string }) => {
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'k-' + b.externalTransactionId },
    body: JSON.stringify(b),
  });
  return { status: res.status, json: await res.json() };
};
const walletOf = async (id: string) => (await fetch(`${app.url}/wallets/${id}`)).json();
const reverse = (w: W, kind: string, ref: { externalTransactionId: string }, amount = '40.00', extra = {}) =>
  body(w, kind, amount, { referenceExternalTransactionId: ref.externalTransactionId, ...extra });

describe('POST /wagering/transactions (REFUND/ROLLBACK)', () => {
  test('REFUND credits a BET once; second REFUND rejected; replay returns original', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    const refund = reverse(w, 'REFUND', bet);
    const r1 = await submit(refund);
    expect(r1).toMatchObject({ status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' } } });
    const le = await sql('select direction from wallet_ledger_entries where transaction_id = ?', [r1.json.transactionId]);
    expect(le).toEqual([{ direction: 'CREDIT' }]);
    expect((await submit(refund)).json).toEqual({ ...r1.json, idempotentReplay: true });
    const r2 = await submit(reverse(w, 'REFUND', bet));
    expect(r2).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
  });

  test('ROLLBACK of WIN debits; would-be-negative rollback rejected with REVERSAL_WOULD_OVERDRAW', async () => {
    const w = await newWallet('10.00');
    const win = body(w, 'WIN', '40.00');
    await submit(win);
    const ok = await submit(reverse(w, 'ROLLBACK', win));
    expect(ok.json).toMatchObject({ status: 'PROCESSED', balance: { amount: '10.00' } });

    const w2 = await newWallet('10.00');
    const win2 = body(w2, 'WIN', '40.00');
    await submit(win2);
    await submit(body(w2, 'BET', '45.00'));
    const neg = await submit(reverse(w2, 'ROLLBACK', win2));
    expect(neg).toMatchObject({ status: 422, json: { failureCode: 'REVERSAL_WOULD_OVERDRAW', balance: { amount: '5.00' } } });
  });

  test('rejects missing reference id, partial amount, round mismatch, and currency conflict', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    expect((await submit(body(w, 'REFUND', '40.00'))).status).toBe(400);
    expect((await submit(reverse(w, 'REFUND', bet, '10.00'))).json.failureCode).toBe('AMOUNT_MISMATCH');
    expect((await submit(reverse(w, 'REFUND', bet, '40.00', { roundId: 'other' }))).json.failureCode)
      .toBe('REFERENCE_MISMATCH');
    const usd = reverse(w, 'REFUND', bet, '40.00', { money: { amount: '40.00', currency: 'USD' } });
    expect((await submit(usd)).json.failureCode).toBe('CURRENCY_MISMATCH');
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '60.00' } });
  });

  test('database forbids a second PROCESSED reversal of the same kind', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    const r = await submit(reverse(w, 'REFUND', bet));
    const [row] = await sql('select * from wager_transactions where id = ?', [r.json.transactionId]);
    const dup = sql(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, round_id, game_id, kind, amount_cents, currency, status, reference_transaction_id, reference_external_transaction_id, created_at)
       values (?, ?, ?, ?, 'h', ?, ?, ?, ?, 'REFUND', 4000, 'BRL', 'PROCESSED', ?, ?, now())`,
      [randomUUID(), 'provider-a', randomUUID(), randomUUID(), w.walletId, w.playerId, 'round-1', 'game-1',
        row!.reference_transaction_id, bet.externalTransactionId],
    );
    await expect(dup).rejects.toThrow(/reversal_once/);
  });

  const ledgerCount = async (walletId: string) => {
    const [row] = await sql('select count(*) as n from wallet_ledger_entries where wallet_id = ?', [walletId]);
    return Number(row!.n);
  };

  test('BET reversed by REFUND cannot be ROLLBACK-ed: REFERENCE_ALREADY_REVERSED, no balance or ledger change', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    expect(await submit(reverse(w, 'REFUND', bet))).toMatchObject({ status: 200, json: { status: 'PROCESSED' } });
    const ledgerBefore = await ledgerCount(w.walletId);
    const r = await submit(reverse(w, 'ROLLBACK', bet));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await ledgerCount(w.walletId)).toBe(ledgerBefore);
  });

  test('BET reversed by ROLLBACK cannot be REFUND-ed: REFERENCE_ALREADY_REVERSED, no balance or ledger change', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    expect(await submit(reverse(w, 'ROLLBACK', bet))).toMatchObject({ status: 200, json: { status: 'PROCESSED' } });
    const ledgerBefore = await ledgerCount(w.walletId);
    const r = await submit(reverse(w, 'REFUND', bet));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await ledgerCount(w.walletId)).toBe(ledgerBefore);
  });

  test('database forbids a PROCESSED ROLLBACK of a reference already reversed by REFUND', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    const r = await submit(reverse(w, 'REFUND', bet));
    const [row] = await sql('select * from wager_transactions where id = ?', [r.json.transactionId]);
    const dup = sql(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, round_id, game_id, kind, amount_cents, currency, status, reference_transaction_id, reference_external_transaction_id, created_at)
       values (?, ?, ?, ?, 'h', ?, ?, ?, ?, 'ROLLBACK', 4000, 'BRL', 'PROCESSED', ?, ?, now())`,
      [randomUUID(), 'provider-a', randomUUID(), randomUUID(), w.walletId, w.playerId, 'round-1', 'game-1',
        row!.reference_transaction_id, bet.externalTransactionId],
    );
    await expect(dup).rejects.toThrow(/reversal_once/);
  });

  test('ROLLBACK of a REFUND is still allowed', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    const refund = reverse(w, 'REFUND', bet);
    const r1 = await submit(refund);
    expect(r1).toMatchObject({ status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' } } });
    const r2 = await submit(reverse(w, 'ROLLBACK', refund));
    expect(r2).toMatchObject({ status: 200, json: { status: 'PROCESSED', balance: { amount: '60.00' } } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '60.00' } });
  });

  test('database forbids a REFUND or ROLLBACK without a reference id', async () => {
    const w = await newWallet();
    for (const kind of ['REFUND', 'ROLLBACK']) {
      const insert = sql(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
           player_id, round_id, game_id, kind, amount_cents, currency, status, created_at)
         values (?, 'provider-a', ?, ?, 'h', ?, ?, 'round-1', 'game-1', ?, 4000, 'BRL', 'PENDING', now())`,
        [randomUUID(), randomUUID(), randomUUID(), w.walletId, w.playerId, kind],
      );
      await expect(insert).rejects.toThrow(/wager_transactions_reversal_has_reference/);
    }
  });

  test('reference that lives in another wallet is REFERENCE_MISMATCH (422), no balance change', async () => {
    const w = await newWallet();
    const other = await newWallet();
    const bet = body(other, 'BET', '40.00');
    await submit(bet);
    const r = await submit(reverse(w, 'REFUND', bet));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_MISMATCH' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await walletOf(other.walletId)).toMatchObject({ balance: { amount: '60.00' } });
  });

  test('REFUND/ROLLBACK with a missing reference but a wrong player or currency is rejected, not PENDING (422)', async () => {
    const w = await newWallet('100.00');
    const missing = { externalTransactionId: randomUUID() };
    for (const kind of ['REFUND', 'ROLLBACK']) {
      const stranger = { walletId: w.walletId, playerId: randomUUID() };
      const notOwner = await submit(reverse(stranger, kind, missing));
      expect(notOwner).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'WALLET_NOT_FOUND', balance: null } });
      const usd = await submit(reverse(w, kind, missing, '40.00', { money: { amount: '40.00', currency: 'USD' } }));
      expect(usd).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH' } });
    }
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
  });

  test('REFUND/ROLLBACK with a missing reference and the right owner and currency is PENDING_REFERENCE (202)', async () => {
    const w = await newWallet('100.00');
    for (const kind of ['REFUND', 'ROLLBACK']) {
      const r = await submit(reverse(w, kind, { externalTransactionId: randomUUID() }));
      expect(r).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    }
  });

  test('REFUND of a WIN or of a declined BET is REFERENCE_KIND_INVALID (422), no balance change', async () => {
    const w = await newWallet('100.00');
    const win = body(w, 'WIN', '10.00');
    await submit(win);
    const onWin = await submit(reverse(w, 'REFUND', win));
    expect(onWin).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' } });

    const poor = await newWallet('5.00');
    const declined = body(poor, 'BET', '40.00');
    expect(await submit(declined)).toMatchObject({ status: 422, json: { failureCode: 'INSUFFICIENT_FUNDS' } });
    const onDeclined = await submit(reverse(poor, 'REFUND', declined));
    expect(onDeclined).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '110.00' } });
    expect(await walletOf(poor.walletId)).toMatchObject({ balance: { amount: '5.00' } });
  });

  test('ROLLBACK of a ROLLBACK is REFERENCE_KIND_INVALID (422), no balance or ledger change', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    const rb = reverse(w, 'ROLLBACK', bet);
    expect(await submit(rb)).toMatchObject({ status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' } } });
    const ledgerBefore = await ledgerCount(w.walletId);
    const r = await submit(reverse(w, 'ROLLBACK', rb));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await ledgerCount(w.walletId)).toBe(ledgerBefore);
  });

  test('ROLLBACK of a LOSS is REFERENCE_KIND_INVALID (422), no balance or ledger change', async () => {
    const w = await newWallet();
    const loss = body(w, 'LOSS', '40.00');
    expect(await submit(loss)).toMatchObject({ status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' } } });
    const ledgerBefore = await ledgerCount(w.walletId);
    const r = await submit(reverse(w, 'ROLLBACK', loss));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await ledgerCount(w.walletId)).toBe(ledgerBefore);
  });

  test('REVERSAL_WOULD_OVERDRAW is persisted as REJECTED, replays identically, and writes no ledger entry', async () => {
    const w = await newWallet('10.00');
    const win = body(w, 'WIN', '40.00');
    await submit(win);
    await submit(body(w, 'BET', '45.00'));
    const rb = reverse(w, 'ROLLBACK', win);
    const first = await submit(rb);
    expect(first).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REVERSAL_WOULD_OVERDRAW' } });
    expect(first.json.failureCode).not.toBe('INSUFFICIENT_FUNDS');
    const [row] = await sql('select status, failure_code from wager_transactions where external_transaction_id = ?',
      [rb.externalTransactionId]);
    expect(row).toEqual({ status: 'REJECTED', failure_code: 'REVERSAL_WOULD_OVERDRAW' });
    expect(await submit(rb)).toMatchObject({ status: 422, json: { failureCode: 'REVERSAL_WOULD_OVERDRAW', idempotentReplay: true } });
    const entries = await sql('select count(*) as n from wallet_ledger_entries where transaction_id = ?', [first.json.transactionId]);
    expect(Number(entries[0]!.n)).toBe(0);
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '5.00' } });
  });

  test('BET already rolled back by ROLLBACK cannot be ROLLBACK-ed again: REFERENCE_ALREADY_REVERSED', async () => {
    const w = await newWallet();
    const bet = body(w, 'BET', '40.00');
    await submit(bet);
    expect(await submit(reverse(w, 'ROLLBACK', bet))).toMatchObject({ status: 200, json: { status: 'PROCESSED' } });
    const ledgerBefore = await ledgerCount(w.walletId);
    const r = await submit(reverse(w, 'ROLLBACK', bet));
    expect(r).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' } });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
    expect(await ledgerCount(w.walletId)).toBe(ledgerBefore);
  });
});
