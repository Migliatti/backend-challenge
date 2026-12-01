import { describe, expect, test } from 'bun:test';
import { evaluateInvariants, failingChecks, type Check, type InvariantFacts } from './invariants';

const clean: InvariantFacts = {
  completedOperations: 1200,
  ledgerDriftWallets: 0,
  duplicateLedgerEntries: 0,
  negativeBalanceWallets: 0,
  unpublishedOutboxMessages: 0,
  terminalWithoutOutboxEvent: 0,
  processedWithoutBalanceEvent: 0,
  openTransactions: 0,
  divergentIdempotencyKeys: 0,
  unexpectedResponses: 0,
  reconciliation: { checked: 20, divergent: 0, failed: 0 },
  sqs: { sent: 300, unterminal: 0 },
};

const byId = (checks: Check[], id: string): Check => {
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
    expect(failingChecks(checks)).toEqual([]);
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

  test('an outbox that did not drain and open transactions each fail', () => {
    const checks = evaluateInvariants({ ...clean, unpublishedOutboxMessages: 4, openTransactions: 2 });
    expect(byId(checks, 'outbox-drained').passed).toBe(false);
    expect(byId(checks, 'open-transactions').passed).toBe(false);
  });

  test('a terminal transaction without its outbox event fails the events check', () => {
    const checks = evaluateInvariants({ ...clean, terminalWithoutOutboxEvent: 1 });
    expect(byId(checks, 'events')).toMatchObject({ passed: false });
    expect(byId(checks, 'events').detail).toContain('1 transação terminal sem evento');
  });

  test('a processed transaction that moved money without its balance event fails the events check', () => {
    const checks = evaluateInvariants({ ...clean, processedWithoutBalanceEvent: 2 });
    expect(byId(checks, 'events')).toMatchObject({ passed: false });
    expect(byId(checks, 'events').detail).toContain('2 transações');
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

  test('unexpected responses are reported but never fail the run', () => {
    const checks = evaluateInvariants({ ...clean, unexpectedResponses: 3 });
    expect(byId(checks, 'responses')).toMatchObject({ passed: false, informational: true });
    expect(byId(checks, 'responses').detail).toContain('3 respostas inesperadas');
    expect(failingChecks(checks)).toEqual([]);
  });

  test('only the checks that are not informational decide the verdict', () => {
    const checks = evaluateInvariants({ ...clean, ledgerDriftWallets: 1, unexpectedResponses: 1 });
    expect(failingChecks(checks).map((c) => c.id)).toEqual(['ledger']);
  });

  test('checks that verify issue #7 stories 18 to 21 say so; the others are extra', () => {
    const checks = evaluateInvariants(clean);
    expect(byId(checks, 'ledger').stories).toEqual([18]);
    expect(byId(checks, 'duplicate-entries').stories).toEqual([19]);
    expect(byId(checks, 'negative').stories).toEqual([19]);
    expect(byId(checks, 'outbox-drained').stories).toEqual([20]);
    expect(byId(checks, 'events').stories).toEqual([20]);
    expect(byId(checks, 'reconciliation').stories).toEqual([21]);
    for (const id of ['execution', 'open-transactions', 'idempotency', 'responses', 'sqs']) {
      expect(byId(checks, id).stories).toEqual([]);
    }
  });
});
