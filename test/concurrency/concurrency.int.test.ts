import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { Subprocess } from 'bun';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { testConfig, assertLedgerInvariant } from '../harness';

/**
 * Ticket 05: per-wallet concurrency across >= 3 real app processes sharing one
 * Postgres. Requests are spread round-robin over the instances.
 */
const INSTANCES = 3;
let procs: Subprocess[] = [];
let urls: string[] = [];
let orm: MikroORM;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function waitLive(url: string) {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${url}/health/live`)).ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`instance ${url} did not start`);
}

beforeAll(async () => {
  const cfg = testConfig();
  orm = await MikroORM.init({ ...ormConfig(cfg.databaseUrl), connect: true });
  await orm.getMigrator().up();
  for (let i = 0; i < INSTANCES; i++) {
    const port = await freePort();
    procs.push(
      Bun.spawn(['bun', 'run', 'src/main.ts'], {
        env: { ...process.env, PORT: String(port), DATABASE_URL: cfg.databaseUrl, SQS_ENDPOINT: cfg.sqsEndpoint },
        stdout: 'ignore',
        stderr: 'ignore',
      }),
    );
    urls.push(`http://127.0.0.1:${port}`);
  }
  await Promise.all(urls.map(waitLive));
});

afterAll(async () => {
  procs.forEach((p) => p.kill());
  await Promise.all(procs.map((p) => p.exited));
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
const at = (i: number) => urls[i % urls.length];

async function newWallet(amount: string) {
  const playerId = randomUUID();
  const res = await fetch(`${at(0)}/wallets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });
  return { walletId: (await res.json()).id as string, playerId };
}

const bet = (w: { walletId: string; playerId: string }, amount: string, ext = randomUUID()) => ({
  providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
  roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' },
});

const submit = (i: number, body: { externalTransactionId: string }, key = `provider-a:${body.externalTransactionId}`) =>
  fetch(`${at(i)}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  });

async function expectBalanceMatchesLedger(walletId: string) {
  const [row] = await sql(
    `select w.balance_cents::bigint as balance,
            coalesce(sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end), 0)::bigint as ledger
       from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
      where w.id = ? group by w.balance_cents`,
    [walletId],
  );
  expect(String(row!.balance)).toBe(String(row!.ledger));
}

describe(`concurrency across ${INSTANCES} instances`, () => {
  test('two simultaneous 80.00 BETs on 100.00: one PROCESSED, one REJECTED, balance 20.00, one DEBIT', async () => {
    const w = await newWallet('100.00');
    const res = await Promise.all([submit(0, bet(w, '80.00')), submit(1, bet(w, '80.00'))]);
    const outs = await Promise.all(res.map((r) => r.json()));
    expect(outs.map((o) => o.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
    expect(outs.find((o) => o.status === 'REJECTED').failureCode).toBe('INSUFFICIENT_FUNDS');
    const wallet = await (await fetch(`${at(2)}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '20.00' }, version: 2 });
    const debits = await sql(`select 1 from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [w.walletId]);
    expect(debits).toHaveLength(1);
    await expectBalanceMatchesLedger(w.walletId);
  });

  test('same BET sent 50x in parallel debits exactly once', async () => {
    const w = await newWallet('100.00');
    const body = bet(w, '10.00');
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => submit(i, body)));
    const outs = await Promise.all(res.map((r) => r.json()));
    // Either applied/replayed (200) or told to resend while the original is in flight (503).
    expect(res.every((r) => r.status === 200 || r.status === 503)).toBe(true);
    expect(outs.filter((o) => o.idempotentReplay === false)).toHaveLength(1);
    const wallet = await (await fetch(`${at(0)}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '90.00' }, version: 2 });
    expect(await sql(`select 1 from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [w.walletId])).toHaveLength(1);
    await expectBalanceMatchesLedger(w.walletId);
  });

  test('many concurrent distinct BETs on one wallet never overdraw and keep balance == ledger', async () => {
    const w = await newWallet('100.00');
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => submit(i, bet(w, '7.00'))));
    const outs = await Promise.all(res.map((r) => r.json()));
    const processed = outs.filter((o) => o.status === 'PROCESSED').length;
    expect(processed).toBe(14); // floor(100 / 7)
    const wallet = await (await fetch(`${at(1)}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '2.00' }, version: 1 + processed });
    await expectBalanceMatchesLedger(w.walletId);
  });

  test('a REJECTED BET does not bump version', async () => {
    const w = await newWallet('5.00');
    expect((await submit(0, bet(w, '10.00'))).status).toBe(422);
    expect((await (await fetch(`${at(1)}/wallets/${w.walletId}`)).json()).version).toBe(1);
  });

  test('distinct wallets are processed in parallel without blocking each other', async () => {
    const a = await newWallet('100.00');
    const b = await newWallet('100.00');
    // Hold wallet A's row lock in an open transaction; B must still go through.
    const conn = orm.em.getConnection();
    const knex = conn.getKnex();
    const trx = await knex.transaction();
    try {
      await trx.raw('select id from wallets where id = ? for update', [a.walletId]);
      const blocked = submit(0, bet(a, '1.00'));
      const started = Date.now();
      const resB = await submit(1, bet(b, '1.00'));
      expect(resB.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(2000);
      const raced = await Promise.race([blocked.then(() => 'done'), Bun.sleep(300).then(() => 'pending')]);
      expect(raced).toBe('pending');
      await trx.commit();
      expect((await blocked).status).toBe(200);
    } finally {
      if (!trx.isCompleted()) await trx.rollback();
    }
    await expectBalanceMatchesLedger(a.walletId);
    await expectBalanceMatchesLedger(b.walletId);
  });
});

describe(`concurrent reversals and cross-wallet idempotency across ${INSTANCES} instances`, () => {
  const reverse = (w: { walletId: string; playerId: string }, kind: 'REFUND' | 'ROLLBACK', ref: { externalTransactionId: string }) => ({
    providerId: 'provider-a', externalTransactionId: randomUUID(), playerId: w.playerId, walletId: w.walletId,
    roundId: 'r', gameId: 'g', kind, money: { amount: '40.00', currency: 'BRL' },
    referenceExternalTransactionId: ref.externalTransactionId,
  });

  const countLedger = async (walletId: string, direction: 'CREDIT' | 'DEBIT') =>
    (await sql(`select 1 from wallet_ledger_entries where wallet_id = ? and direction = ?`, [walletId, direction])).length;

  test('two simultaneous REFUNDs of one BET credit exactly once; the other is REFERENCE_ALREADY_REVERSED', async () => {
    const w = await newWallet('100.00');
    const original = bet(w, '40.00');
    expect((await submit(0, original)).status).toBe(200);
    const creditsBefore = await countLedger(w.walletId, 'CREDIT');
    const res = await Promise.all([
      submit(0, reverse(w, 'REFUND', original)),
      submit(1, reverse(w, 'REFUND', original)),
    ]);
    const outs = await Promise.all(res.map((r) => r.json()));
    expect(res.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(outs.map((o) => o.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
    expect(outs.find((o) => o.status === 'REJECTED').failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    expect(await countLedger(w.walletId, 'CREDIT') - creditsBefore).toBe(1);
    const wallet = await (await fetch(`${at(2)}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '100.00' }, version: 3 });
    await expectBalanceMatchesLedger(w.walletId);
  });

  test('a simultaneous REFUND and ROLLBACK of one BET credit exactly once', async () => {
    const w = await newWallet('100.00');
    const original = bet(w, '40.00');
    expect((await submit(0, original)).status).toBe(200);
    const creditsBefore = await countLedger(w.walletId, 'CREDIT');
    const res = await Promise.all([
      submit(0, reverse(w, 'REFUND', original)),
      submit(1, reverse(w, 'ROLLBACK', original)),
    ]);
    const outs = await Promise.all(res.map((r) => r.json()));
    expect(outs.map((o) => o.status).sort()).toEqual(['PROCESSED', 'REJECTED']);
    expect(outs.find((o) => o.status === 'REJECTED').failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    expect(await countLedger(w.walletId, 'CREDIT') - creditsBefore).toBe(1);
    const wallet = await (await fetch(`${at(0)}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '100.00' }, version: 3 });
    await expectBalanceMatchesLedger(w.walletId);
  });

  test('the same Idempotency-Key sent to two wallets at once: one PROCESSED, the other IDEMPOTENCY_CONFLICT', async () => {
    const a = await newWallet('100.00');
    const b = await newWallet('100.00');
    const key = `provider-a:${randomUUID()}`;
    const res = await Promise.all([
      submit(0, bet(a, '10.00'), key),
      submit(1, bet(b, '10.00'), key),
    ]);
    const outs = await Promise.all(res.map((r) => r.json()));
    const won = res.findIndex((r) => r.status === 200);
    expect(won).toBeGreaterThanOrEqual(0);
    const lost = 1 - won;
    expect(res[lost]!.status).toBe(409);
    expect(outs[won]).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
    expect(outs[lost].failureCode).toBe('IDEMPOTENCY_CONFLICT');
    expect(await sql(`select 1 from wager_transactions where provider_id = 'provider-a' and idempotency_key = ?`, [key]))
      .toHaveLength(1);
    const winner = won === 0 ? a : b;
    const loser = won === 0 ? b : a;
    expect(await (await fetch(`${at(2)}/wallets/${winner.walletId}`)).json())
      .toMatchObject({ balance: { amount: '90.00' }, version: 2 });
    expect(await (await fetch(`${at(2)}/wallets/${loser.walletId}`)).json())
      .toMatchObject({ balance: { amount: '100.00' }, version: 1 });
    expect(await countLedger(loser.walletId, 'DEBIT')).toBe(0);
    await expectBalanceMatchesLedger(winner.walletId);
    await expectBalanceMatchesLedger(loser.walletId);
  });
});
