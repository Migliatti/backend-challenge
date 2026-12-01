import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { WageringRepository } from '../../src/infrastructure/wagering/wagering.repository';
import { HTTP_STATUS_BY_TX_STATUS } from '../../src/interface/wagering/wagering.controller';
import { parseTransaction } from '../../src/interface/wagering/wagering.parse';
import { FailureCode, WageringError } from '../../src/domain/wagering/failure-code';
import { WagerTransactionStatus } from '../../src/domain/wallet/wager-transaction';
import { createTestWallet, startApp, testConfig, type RunningApp, type TestWallet, assertLedgerInvariant } from '../harness';

/** README 6.3: FAILED = permanent infrastructure error, terminal and auditable. */
const config = { ...testConfig(), outboxPollMs: 0 };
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

class BrokenRepository extends WageringRepository {
  constructor(orm: MikroORM, private readonly error: unknown) {
    super(orm, testConfig());
  }
  protected override apply(): never {
    throw this.error;
  }
}

function bet(w: TestWallet) {
  const ext = randomUUID();
  return parseTransaction(`provider-a:${ext}`, {
    providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
    roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '10.00', currency: 'BRL' },
  });
}

describe('FAILED (permanent infrastructure error)', () => {
  test('is recorded in a separate transaction after rollback: terminal, auditable, no balance effect', async () => {
    const w = await createTestWallet(app);
    const tx = bet(w);
    const r = await new BrokenRepository(orm, new Error('invariant broken')).submitTransaction(tx, new Date());
    expect(r).toMatchObject({ status: 'FAILED', failureCode: FailureCode.PermanentProcessingError, idempotentReplay: false });
    expect(r.balance?.toString()).toBe('100.00');
    expect(HTTP_STATUS_BY_TX_STATUS[WagerTransactionStatus.Failed]).toBe(500);

    const [row] = await sql('select status, failure_code, processed_at from wager_transactions where id = ?', [tx.id]);
    expect(row).toMatchObject({ status: 'FAILED', failure_code: 'PERMANENT_PROCESSING_ERROR' });
    expect(row!.processed_at).not.toBeNull();
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [tx.id])).toHaveLength(0);
    const [wallet] = await sql('select balance_cents from wallets where id = ?', [w.walletId]);
    expect(String(wallet!.balance_cents)).toBe('10000');

    // Terminal: a healthy retry with the same key replays FAILED instead of applying.
    const again = await new WageringRepository(orm, testConfig()).submitTransaction(tx, new Date());
    expect(again).toMatchObject({ status: 'FAILED', failureCode: FailureCode.PermanentProcessingError, idempotentReplay: true });
  });

  test('over HTTP: a permanent error answers 500 FAILED, and the same key replays 500', async () => {
    // A trigger that raises a non-transient SQLSTATE (P0001) for one wallet's ledger writes only.
    const w = await createTestWallet(app);
    const fn = `t24_break_${w.walletId.replace(/-/g, '')}`;
    await sql(`create or replace function ${fn}() returns trigger language plpgsql as $$
      begin
        if new.wallet_id::text = '${w.walletId}' then raise exception 'simulated permanent failure'; end if;
        return new;
      end $$`);
    await sql(`create trigger ${fn} before insert on wallet_ledger_entries for each row execute function ${fn}()`);
    try {
      const ext = randomUUID();
      const submit = () =>
        fetch(`${app.url}/wagering/transactions`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}` },
          body: JSON.stringify({
            providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
            roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '10.00', currency: 'BRL' },
          }),
        });
      const res = await submit();
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ status: 'FAILED', failureCode: 'PERMANENT_PROCESSING_ERROR', idempotentReplay: false });

      const replay = await submit();
      expect(replay.status).toBe(500);
      expect(await replay.json()).toMatchObject({ status: 'FAILED', failureCode: 'PERMANENT_PROCESSING_ERROR', idempotentReplay: true });
      const [wallet] = await sql('select balance_cents from wallets where id = ?', [w.walletId]);
      expect(String(wallet!.balance_cents)).toBe('10000'); // no balance effect from the failed BET
    } finally {
      await sql(`drop trigger if exists ${fn} on wallet_ledger_entries`);
      await sql(`drop function if exists ${fn}()`);
    }
  });

  test('transient and domain errors are not recorded as FAILED', async () => {
    const w = await createTestWallet(app);
    for (const err of [
      new WageringError(FailureCode.TemporarilyUnavailable, 'x'),
      Object.assign(new Error('conn'), { code: 'ECONNRESET' }),
    ]) {
      const tx = bet(w);
      await expect(new BrokenRepository(orm, err).submitTransaction(tx, new Date())).rejects.toBeDefined();
      expect(await sql('select 1 from wager_transactions where id = ?', [tx.id])).toHaveLength(0);
    }
  });
});
