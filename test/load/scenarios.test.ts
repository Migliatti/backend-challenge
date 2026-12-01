import 'reflect-metadata';
import { describe, expect, test } from 'bun:test';
import { parseTransaction } from '../../src/interface/wagering/wagering.controller';
import { parseEnvelope } from '../../src/interface/wagering/wagering.consumer';
import {
  createOperations, walletSpecs, type LoadWallet, type Operation,
} from './scenarios';

const NOW = () => new Date('2026-12-01T00:00:00.000Z');

function wallets(scenario: 'distributed' | 'hot' | 'mixed' | 'sqs', count: number): LoadWallet[] {
  return walletSpecs('seed-a', scenario, count).map((spec, i) => ({
    walletId: `0192f291-27dd-7d3f-8071-${String(i).padStart(12, '0')}`,
    playerId: spec.playerId,
    lowFunds: spec.lowFunds,
  }));
}

function take(gen: () => Operation, n: number): Operation[] {
  return Array.from({ length: n }, () => gen());
}

describe('walletSpecs', () => {
  test('hot uses exactly one wallet, the other scenarios use the requested count', () => {
    expect(walletSpecs('s', 'hot', 50)).toHaveLength(1);
    expect(walletSpecs('s', 'distributed', 50)).toHaveLength(50);
  });

  test('mixed scenario has low-funds wallets, so some BETs are rejected on purpose', () => {
    const specs = walletSpecs('s', 'mixed', 20);
    expect(specs.some((w) => w.lowFunds)).toBe(true);
    expect(specs.find((w) => w.lowFunds)?.initialBalance).toBe('1.00');
    expect(walletSpecs('s', 'distributed', 20).some((w) => w.lowFunds)).toBe(false);
  });

  test('player ids are deterministic per seed', () => {
    expect(walletSpecs('s', 'mixed', 3).map((w) => w.playerId)).toEqual(walletSpecs('s', 'mixed', 3).map((w) => w.playerId));
    expect(walletSpecs('s', 'mixed', 3)[0]?.playerId).not.toBe(walletSpecs('t', 'mixed', 3)[0]?.playerId);
  });
});

describe('createOperations', () => {
  test('the same seed and wallets produce the same operation sequence', () => {
    const w = wallets('mixed', 10);
    const a = JSON.stringify(take(createOperations('mixed', 'seed-a', w, NOW), 400));
    const b = JSON.stringify(take(createOperations('mixed', 'seed-a', w, NOW), 400));
    const other = JSON.stringify(take(createOperations('mixed', 'seed-b', w, NOW), 400));
    expect(a).toBe(b);
    expect(a).not.toBe(other);
  });

  test('every HTTP body is accepted by the API parser, with its idempotency key', () => {
    for (const scenario of ['distributed', 'hot', 'mixed'] as const) {
      for (const op of take(createOperations(scenario, 'seed-a', wallets(scenario, 10), NOW), 600)) {
        expect(op.channel).toBe('http');
        if (op.channel !== 'http') continue;
        expect(() => parseTransaction(op.idempotencyKey, op.body)).not.toThrow();
        expect(op.idempotencyKey).toBe(`${op.body.providerId}:${op.body.externalTransactionId}`);
      }
    }
  });

  test('every SQS envelope is accepted by the consumer parser and its data by the API parser', () => {
    const ops = take(createOperations('sqs', 'seed-a', wallets('sqs', 10), NOW), 300);
    for (const op of ops) {
      expect(op.channel).toBe('sqs');
      if (op.channel !== 'sqs') continue;
      const envelope = parseEnvelope(op.body);
      expect(envelope.messageId).toBe(op.messageId);
      const data = envelope.data as Record<string, unknown>;
      expect(() => parseTransaction(data.idempotencyKey as string, data)).not.toThrow();
    }
    expect(new Set(ops.map((o) => (o.channel === 'sqs' ? o.messageId : ''))).size).toBe(300);
  });

  test('distributed and sqs use only BET, WIN (and LOSS for sqs), spread over the wallets', () => {
    const w = wallets('distributed', 10);
    const ops = take(createOperations('distributed', 'seed-a', w, NOW), 500).filter((o) => o.channel === 'http');
    expect(new Set(ops.map((o) => o.label))).toEqual(new Set(['BET', 'WIN']));
    expect(new Set(ops.map((o) => (o.channel === 'http' ? o.body.walletId : '')))).toHaveProperty('size', 10);
  });

  test('hot sends every operation to the single wallet', () => {
    const w = wallets('hot', 1);
    const ops = take(createOperations('hot', 'seed-a', w, NOW), 200);
    expect(new Set(ops.map((o) => (o.channel === 'http' ? o.body.walletId : '')))).toEqual(new Set([w[0]!.walletId]));
  });

  test('mixed exercises every path: replays, conflicts, reversals, early reversals and rejected BETs', () => {
    const w = wallets('mixed', 20);
    const ops = take(createOperations('mixed', 'seed-a', w, NOW), 4000).filter((o): o is Extract<Operation, { channel: 'http' }> => o.channel === 'http');
    const labels = new Set(ops.map((o) => o.label));
    for (const expected of ['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK', 'BET replay', 'BET conflict', 'REFUND early']) {
      expect(labels).toContain(expected);
    }
    const lowWalletIds = new Set(w.filter((x) => x.lowFunds).map((x) => x.walletId));
    expect(ops.some((o) => o.label === 'BET' && lowWalletIds.has(o.body.walletId))).toBe(true);
  });

  test('a replay repeats an earlier request exactly, a conflict reuses its key with another amount', () => {
    const ops = take(createOperations('mixed', 'seed-a', wallets('mixed', 20), NOW), 4000).filter((o): o is Extract<Operation, { channel: 'http' }> => o.channel === 'http');
    const firstByKey = new Map<string, Extract<Operation, { channel: 'http' }>>();
    for (const op of ops) {
      if (op.variant === 'new') firstByKey.set(op.idempotencyKey, op);
    }
    const replays = ops.filter((o) => o.variant === 'replay');
    const conflicts = ops.filter((o) => o.variant === 'conflict');
    expect(replays.length).toBeGreaterThan(0);
    expect(conflicts.length).toBeGreaterThan(0);
    for (const r of replays) {
      expect(JSON.stringify(r.body)).toBe(JSON.stringify(firstByKey.get(r.idempotencyKey)?.body));
    }
    for (const c of conflicts) {
      const original = firstByKey.get(c.idempotencyKey);
      expect(original).toBeDefined();
      expect(c.body.money.amount).not.toBe(original?.body.money.amount);
    }
  });

  test('an early reversal is followed by the BET it references, with the same wallet, round and amount', () => {
    const ops = take(createOperations('mixed', 'seed-a', wallets('mixed', 20), NOW), 4000);
    const http = ops.map((o, i) => ({ o, i })).filter((x): x is { o: Extract<Operation, { channel: 'http' }>; i: number } => x.o.channel === 'http');
    const early = http.filter((x) => x.o.label === 'REFUND early');
    expect(early.length).toBeGreaterThan(0);
    for (const { o, i } of early.slice(0, 20)) {
      const refBody = o.body;
      const bet = http.find((x) => x.i > i && x.o.label === 'BET' && x.o.body.externalTransactionId === refBody.referenceExternalTransactionId);
      expect(bet).toBeDefined();
      expect(bet!.i - i).toBeLessThanOrEqual(12); // EARLY_DELAY plus any backlog of earlier reversals
      expect(bet!.o.body.walletId).toBe(refBody.walletId);
      expect(bet!.o.body.roundId).toBe(refBody.roundId);
      expect(bet!.o.body.money.amount).toBe(refBody.money.amount);
    }
  });

  test('flush releases the BETs still held back, so no early reversal is left without its reference', () => {
    const gen = createOperations('mixed', 'seed-a', wallets('mixed', 20), NOW);
    // Stop right after an early reversal: its BET is still held back at this point.
    let last = gen();
    while (!(last.channel === 'http' && last.variant === 'early')) last = gen();
    expect(last.channel === 'http' && last.label).toBe('REFUND early');
    const referenced = last.channel === 'http' ? last.body.referenceExternalTransactionId : undefined;
    const flushed = gen.flush();
    expect(flushed.every((o) => o.channel === 'http' && o.label === 'BET')).toBe(true);
    expect(flushed.map((o) => (o.channel === 'http' ? o.body.externalTransactionId : ''))).toContain(referenced!);
    expect(gen.flush()).toEqual([]);
  });

  test('external transaction ids are unique across new operations', () => {
    const ops = take(createOperations('mixed', 'seed-a', wallets('mixed', 20), NOW), 4000).filter((o): o is Extract<Operation, { channel: 'http' }> => o.channel === 'http' && o.variant === 'new');
    const ids = ops.map((o) => o.body.externalTransactionId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
