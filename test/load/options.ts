import type { Role } from '../../src/config';

export const SCENARIOS = ['distributed', 'hot', 'mixed', 'sqs'] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export interface LoadOptions {
  smoke: boolean;
  replicas: Record<Role, number>;
  warmupMs: number;
  durationMs: number;
  /** Target HTTP operations per second, per HTTP scenario. */
  rate: number;
  /** Target messages per second in the SQS scenario. */
  sqsRate: number;
  /** Wallets created per scenario. */
  wallets: number;
  seed: string;
  scenarios: ScenarioName[];
  drainTimeoutMs: number;
  reconciliationSample: number;
  reportDir: string;
}

export class LoadOptionsError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid load test options:\n  - ${problems.join('\n  - ')}`);
    this.name = 'LoadOptionsError';
  }
}

interface Profile {
  replicas: number;
  warmupS: number;
  durationS: number;
  rate: number;
  sqsRate: number;
  wallets: number;
  drainTimeoutS: number;
  reconciliationSample: number;
  reportDir: string;
}

const FULL: Profile = {
  replicas: 3, warmupS: 30, durationS: 120, rate: 200, sqsRate: 50, wallets: 200,
  drainTimeoutS: 60, reconciliationSample: 20, reportDir: 'reports/load',
};

/** Seconds of traffic and a handful of wallets: enough to exercise every path, fast enough for the integration suite. */
const SMOKE: Profile = {
  replicas: 1, warmupS: 0, durationS: 3, rate: 20, sqsRate: 10, wallets: 10,
  drainTimeoutS: 20, reconciliationSample: 3, reportDir: 'reports/load-smoke',
};

export const DEFAULT_SEED = 'wagering-load-1';

export const USAGE = `Usage: bun run test:load [options]
  --smoke                       short profile (3s per scenario, 1 replica per role)
  --replicas-api=N              API replicas            (default 3)
  --replicas-consumer=N         SQS consumer replicas   (default 3)
  --replicas-outbox=N           outbox publisher replicas (default 3)
  --replicas-pending=N          pending-reference worker replicas (default 3)
  --warmup=S                    warmup seconds per scenario, discarded (default 30)
  --duration=S                  measured seconds per scenario (default 120)
  --rate=N                      target operations/s for HTTP scenarios (default 200)
  --sqs-rate=N                  target messages/s for the SQS scenario (default 50)
  --wallets=N                   wallets per scenario (default 200)
  --seed=TEXT                   seed for generated ids and choices (default ${DEFAULT_SEED})
  --scenarios=a,b               subset of distributed,hot,mixed,sqs (default all)
  --drain-timeout=S             max seconds to wait for the outbox and SQS to settle (default 60)
  --reconciliation-sample=N     wallets reconciled at the end (default 20)
  --report-dir=PATH             where the timestamped report folder is created (default reports/load)`;

const INTEGER_FLAGS: Record<string, { min: number }> = {
  'replicas-api': { min: 1 },
  'replicas-consumer': { min: 1 },
  'replicas-outbox': { min: 1 },
  'replicas-pending': { min: 1 },
  warmup: { min: 0 },
  duration: { min: 1 },
  rate: { min: 1 },
  'sqs-rate': { min: 1 },
  wallets: { min: 1 },
  'drain-timeout': { min: 1 },
  'reconciliation-sample': { min: 0 },
};

/**
 * Parses `--flag=value` arguments over the full or smoke profile. Every problem is collected and
 * reported together in a LoadOptionsError.
 */
export function parseLoadOptions(argv: readonly string[]): LoadOptions {
  const problems: string[] = [];
  const values = new Map<string, string>();
  let smoke = false;
  for (const arg of argv) {
    if (arg === '--smoke') {
      smoke = true;
      continue;
    }
    const m = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (!m || !(m[1]! in INTEGER_FLAGS || ['seed', 'scenarios', 'report-dir'].includes(m[1]!))) {
      problems.push(`unknown or malformed argument "${arg}"`);
      continue;
    }
    values.set(m[1]!, m[2]!);
  }

  const profile = smoke ? SMOKE : FULL;
  const int = (flag: string, fallback: number): number => {
    const raw = values.get(flag);
    if (raw === undefined) return fallback;
    const min = INTEGER_FLAGS[flag]!.min;
    if (!/^\d+$/.test(raw) || Number(raw) < min) {
      problems.push(`--${flag} must be an integer >= ${min} (got "${raw}")`);
      return fallback;
    }
    return Number(raw);
  };

  const scenarios: ScenarioName[] = [];
  const rawScenarios = values.get('scenarios');
  if (rawScenarios === undefined) {
    scenarios.push(...SCENARIOS);
  } else {
    for (const name of rawScenarios.split(',').map((s) => s.trim()).filter(Boolean)) {
      if ((SCENARIOS as readonly string[]).includes(name)) scenarios.push(name as ScenarioName);
      else problems.push(`--scenarios: unknown scenario "${name}" (use ${SCENARIOS.join(', ')})`);
    }
    if (scenarios.length === 0) problems.push('--scenarios must name at least one scenario');
  }

  const seed = values.get('seed') ?? DEFAULT_SEED;
  if (seed.trim() === '') problems.push('--seed must not be empty');
  const reportDir = values.get('report-dir') ?? profile.reportDir;
  if (reportDir.trim() === '') problems.push('--report-dir must not be empty');

  const replicas = profile.replicas;
  const options: LoadOptions = {
    smoke,
    replicas: {
      api: int('replicas-api', replicas),
      consumer: int('replicas-consumer', replicas),
      outbox: int('replicas-outbox', replicas),
      'pending-worker': int('replicas-pending', replicas),
    },
    warmupMs: int('warmup', profile.warmupS) * 1000,
    durationMs: int('duration', profile.durationS) * 1000,
    rate: int('rate', profile.rate),
    sqsRate: int('sqs-rate', profile.sqsRate),
    wallets: int('wallets', profile.wallets),
    seed,
    scenarios,
    drainTimeoutMs: int('drain-timeout', profile.drainTimeoutS) * 1000,
    reconciliationSample: int('reconciliation-sample', profile.reconciliationSample),
    reportDir,
  };
  if (problems.length > 0) throw new LoadOptionsError(problems);
  return options;
}
