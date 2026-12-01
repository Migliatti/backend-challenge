import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { testConfig } from '../harness';
import { spawnRole, stopAll } from '../processes';

/**
 * Spec 6 / ticket #47, seam 2: the stdout of a real `api` process. Every line is JSON with the
 * process identity; the X-Correlation-Id the caller sent is echoed and stamped on that request's
 * lines; wager ids appear without being passed per call; no money value or request body is logged.
 */
beforeAll(async () => {
  const orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  try {
    await orm.getMigrator().up();
  } finally {
    await orm.close(true);
  }
});

afterEach(async () => {
  await stopAll('SIGKILL');
});

const AMOUNT_WALLET = '987.65';
const AMOUNT_BET = '12.34';
const ROUND_SENTINEL = `round-${randomUUID()}`;

describe('structured logs of the api process', () => {
  test('one JSON line per event, correlated per request, with redacted money and bodies', async () => {
    const api = await spawnRole('api', testConfig(), { LOG_LEVEL: 'info', INSTANCE_ID: 'api-logs-test' });

    const playerId = randomUUID();
    const created = await fetch(`${api.url}/wallets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId, initialBalance: { amount: AMOUNT_WALLET, currency: 'BRL' } }),
    });
    const createdText = await created.text();
    if (created.status !== 201) throw new Error(`wallet ${created.status} ${createdText}`);
    const wallet = JSON.parse(createdText) as { id: string };

    const externalTransactionId = randomUUID();
    const bet = await fetch(`${api.url}/wagering/transactions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `provider-a:${externalTransactionId}`,
        'x-correlation-id': 'corr-seam2-bet',
      },
      body: JSON.stringify({
        providerId: 'provider-a', externalTransactionId, playerId, walletId: wallet.id,
        roundId: ROUND_SENTINEL, gameId: 'game-1', kind: 'BET', money: { amount: AMOUNT_BET, currency: 'BRL' },
      }),
    });
    const betText = await bet.text();
    if (bet.status !== 200) throw new Error(`bet ${bet.status} ${betText}`);
    expect(bet.headers.get('x-correlation-id')).toBe('corr-seam2-bet');
    const { transactionId } = JSON.parse(betText) as { transactionId: string };

    await api.stop('SIGTERM');
    const out = await api.stdout();

    const lines = out.split('\n').filter((line) => line.trim() !== '');
    expect(lines.length).toBeGreaterThan(0);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const line of parsed) {
      expect(line).toMatchObject({ role: 'api', instanceId: 'api-logs-test' });
      expect(typeof line.level).toBe('string');
      expect(new Date(line.time as string).toISOString()).toBe(line.time as string);
      expect(typeof line.msg).toBe('string');
    }

    const processed = parsed.find((line) => line.msg === 'wager.processed' && line.correlationId === 'corr-seam2-bet');
    expect(processed).toMatchObject({
      level: 'info', status: 'PROCESSED', transactionId, walletId: wallet.id, providerId: 'provider-a',
    });

    expect(out).not.toContain(AMOUNT_BET);
    expect(out).not.toContain(AMOUNT_WALLET);
    expect(out).not.toContain(ROUND_SENTINEL);
    expect(out).not.toContain('"money"');
    expect(out).not.toContain('"amount"');
  }, 60_000);
});
