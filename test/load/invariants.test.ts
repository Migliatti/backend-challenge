import { describe, expect, test } from 'bun:test';
import { evaluateInvariants, type InvariantFacts } from './invariants';

const clean: InvariantFacts = {
  completedOperations: 1200,
  ledgerDriftWallets: 0,
  duplicateLedgerEntries: 0,
  negativeBalanceWallets: 0,
  unpublishedOutboxMessages: 0,
  terminalWithoutOutboxEvent: 0,
  openTransactions: 0,
  divergentIdempotencyKeys: 0,
  unexpectedResponses: 0,
  reconciliation: { checked: 20, divergent: 0, failed: 0 },
  sqs: { sent: 300, unterminal: 0 },
};

const byId = (checks: ReturnType<typeof evaluateInvariants>, id: string) => {
  const found = checks.find((c) => c.id === id);
  if (!found) throw new Error(`no check ${id}`);
  return found;
};

describe('evaluateInvariants', () => {
  test('a clean run passes every check', () => {
    const checks = evaluateInvariants(clean);
    expect(checks.map((c) => c.id)).toEqual([
      'execution', 'ledger', 'duplicate-entries', 'negative', 'outbox-drained', 'events',
      'open-transactions', 'idempotency', 'responses', 'reconciliation', 'sqs',
    ]);
    expect(checks.filter((c) => !c.passed)).toEqual([]);
  });

  test('each financial violation fails its own check and says how many were found', () => {
    const checks = evaluateInvariants({
      ...clean,
      ledgerDriftWallets: 2,
      duplicateLedgerEntries: 1,
      negativeBalanceWallets: 3,
    });
    expect(byId(checks, 'ledger')).toMatchObject({ passed: false });
    expect(byId(checks, 'ledger').detail).toContain('2');
    expect(byId(checks, 'duplicate-entries')).toMatchObject({ passed: false });
    expect(byId(checks, 'negative')).toMatchObject({ passed: false });
    expect(byId(checks, 'outbox-drained').passed).toBe(true);
  });

  test('an outbox that did not drain, missing events and open transactions each fail', () => {
    const checks = evaluateInvariants({ ...clean, unpublishedOutboxMessages: 4, terminalWithoutOutboxEvent: 1, openTransactions: 2 });
    expect(byId(checks, 'outbox-drained').passed).toBe(false);
    expect(byId(checks, 'events').passed).toBe(false);
    expect(byId(checks, 'open-transactions').passed).toBe(false);
  });

  test('a diverging reconciliation or an unterminated SQS message fails', () => {
    const checks = evaluateInvariants({
      ...clean,
      reconciliation: { checked: 20, divergent: 1, failed: 0 },
      sqs: { sent: 300, unterminal: 2 },
    });
    expect(byId(checks, 'reconciliation').passed).toBe(false);
    expect(byId(checks, 'sqs').passed).toBe(false);
  });

  test('a run that completed nothing fails, so an empty run cannot pass', () => {
    expect(byId(evaluateInvariants({ ...clean, completedOperations: 0 }), 'execution').passed).toBe(false);
  });

  test('when the SQS scenario did not run, its check passes and says so', () => {
    const check = byId(evaluateInvariants({ ...clean, sqs: { sent: 0, unterminal: 0 } }), 'sqs');
    expect(check.passed).toBe(true);
    expect(check.detail).toContain('não executado');
  });
});
