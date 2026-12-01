import { describe, expect, test } from 'bun:test';
import { LoadOptionsError, parseLoadOptions } from './options';

describe('parseLoadOptions', () => {
  test('full profile defaults: 3 replicas per role, 30s warmup, 2 min per scenario, all scenarios', () => {
    const o = parseLoadOptions([]);
    expect(o.smoke).toBe(false);
    expect(o.replicas).toEqual({ api: 3, consumer: 3, outbox: 3, 'pending-worker': 3 });
    expect(o.warmupMs).toBe(30_000);
    expect(o.durationMs).toBe(120_000);
    expect(o.scenarios).toEqual(['distributed', 'hot', 'mixed', 'sqs']);
    expect(o.reportDir).toBe('reports/load');
  });

  test('explicit flags override defaults', () => {
    const o = parseLoadOptions([
      '--replicas-api=2', '--replicas-consumer=4', '--replicas-outbox=1', '--replicas-pending=5',
      '--warmup=5', '--duration=60', '--rate=300', '--sqs-rate=80', '--wallets=50', '--seed=run-7',
      '--scenarios=hot,sqs', '--drain-timeout=10', '--reconciliation-sample=7', '--report-dir=out/x',
    ]);
    expect(o.replicas).toEqual({ api: 2, consumer: 4, outbox: 1, 'pending-worker': 5 });
    expect(o).toMatchObject({
      warmupMs: 5000, durationMs: 60_000, rate: 300, sqsRate: 80, wallets: 50, seed: 'run-7',
      scenarios: ['hot', 'sqs'], drainTimeoutMs: 10_000, reconciliationSample: 7, reportDir: 'out/x',
    });
  });

  test('--smoke uses a short profile, and explicit flags still win over it', () => {
    const smoke = parseLoadOptions(['--smoke']);
    expect(smoke).toMatchObject({ smoke: true, durationMs: 3000, warmupMs: 0, replicas: { api: 1, consumer: 1, outbox: 1, 'pending-worker': 1 } });
    expect(parseLoadOptions(['--smoke', '--duration=9']).durationMs).toBe(9000);
  });

  test('reports every invalid value at once', () => {
    let error: unknown;
    try {
      parseLoadOptions(['--replicas-api=0', '--rate=abc', '--scenarios=nope', '--unknown=1', 'positional']);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LoadOptionsError);
    const problems = (error as LoadOptionsError).problems.join('\n');
    expect(problems).toContain('--replicas-api');
    expect(problems).toContain('--rate');
    expect(problems).toContain('nope');
    expect(problems).toContain('--unknown');
    expect(problems).toContain('positional');
  });
});
