import { describe, expect, test } from 'bun:test';
import { renderReport, type RunReport, type ScenarioReport } from './report';
import { parseLoadOptions } from './options';
import type { Check } from './invariants';

const scenario = (over: Partial<ScenarioReport> = {}): ScenarioReport => ({
  name: 'mixed',
  rate: 200,
  warmupS: 30,
  durationS: 120,
  dispatched: 24000,
  measuredOps: 24000,
  completedInWindow: 23800,
  throughput: 198.3,
  latency: {
    BET: { count: 10000, mean: 12.1, p50: 10, p95: 25, p99: 40, max: 120 },
    'REFUND early': null,
  },
  outcomes: { ok: 22000, business: 1500, conflict: 500, transient: 0, server: 0, network: 0, unexpected: 0 },
  statuses: { '200': 21000, '202': 1000, '409': 500, '422': 1500 },
  lateness: { count: 24000, mean: 0.2, p50: 0, p95: 0, p99: 1, max: 3 },
  server: { deltas: { wager_lock_conflicts_total: 7, wager_duplicates_total: 300 }, meanServerLatencyMs: 4.2 },
  outbox: { maxLagMs: 850, maxPending: 120, endPending: 0, drainMs: 1400 },
  postgres: { maxActive: 33, maxLockWaiters: 2 },
  ...over,
});

const checks = (failing = false): Check[] => [
  { id: 'execution', title: 'Operações concluídas', passed: true, detail: '24000 operações' },
  { id: 'ledger', title: 'Saldo = ledger', passed: !failing, detail: failing ? '1 wallet divergente' : '0 wallets' },
];

const report = (over: Partial<RunReport> = {}): RunReport => ({
  options: parseLoadOptions(['--smoke']),
  environment: {
    startedAt: '2026-12-01T10:00:00.000Z',
    commit: 'abc1234',
    os: 'darwin 27',
    cpu: 'Test CPU',
    cores: 8,
    memoryGb: 16,
    bunVersion: '1.2.23',
    postgresVersion: 'PostgreSQL 16.4',
    postgresImage: 'postgres:16-alpine',
    localstackImage: 'localstack/localstack:3.8',
  },
  scenarios: [scenario()],
  checks: checks(false),
  finishedAt: '2026-12-01T10:20:00.000Z',
  ...over,
});

describe('renderReport', () => {
  test('a passing run states APROVADO and lists each invariant', () => {
    const md = renderReport(report());
    expect(md.startsWith('# Teste de carga')).toBe(true);
    expect(md).toContain('## Ambiente');
    expect(md).toContain('## Metodologia');
    expect(md).toContain('## Cenários');
    expect(md).toContain('## Invariantes');
    expect(md).toContain('Veredito: APROVADO');
    expect(md).toContain('Saldo = ledger');
  });

  test('a failing invariant makes the verdict REPROVADO and shows its detail', () => {
    const md = renderReport(report({ checks: checks(true) }));
    expect(md).toContain('Veredito: REPROVADO');
    expect(md).toContain('1 wallet divergente');
  });

  test('shows the environment, replicas and the commit used', () => {
    const md = renderReport(report());
    expect(md).toContain('Test CPU');
    expect(md).toContain('PostgreSQL 16.4');
    expect(md).toContain('localstack/localstack:3.8');
    expect(md).toContain('abc1234');
    expect(md).toContain('api=1');
  });

  test('a scenario table has throughput, latency by kind and errors by class', () => {
    const md = renderReport(report());
    expect(md).toContain('198.3');
    expect(md).toContain('| BET |');
    expect(md).toContain('p99');
    expect(md).toContain('| business | 1500 |');
    expect(md).toContain('REFUND early');
    expect(md).toContain('wager_lock_conflicts_total');
  });

  test('SQS results appear only for the sqs scenario', () => {
    expect(renderReport(report()).includes('Mensagens SQS')).toBe(false);
    const sqs = scenario({
      name: 'sqs',
      sqs: { sent: 300, measured: 280, timeToTerminal: { count: 280, mean: 900, p50: 800, p95: 1500, p99: 2000, max: 2500 }, queueDepthMax: 40, dlqDepth: 0, unterminal: 0 },
    });
    const md = renderReport(report({ scenarios: [sqs] }));
    expect(md).toContain('Mensagens SQS');
    expect(md).toContain('Tempo até terminal');
    expect(md).toContain('DLQ');
  });

  test('a scenario with no samples shows a dash instead of crashing', () => {
    const md = renderReport(report({ scenarios: [scenario({ lateness: null, latency: {}, throughput: 0 })] }));
    expect(md).toContain('—');
  });
});
