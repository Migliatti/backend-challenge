import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GetQueueAttributesCommand, GetQueueUrlCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ROLES, type AppConfig } from '../../src/config';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { scrapeMetrics } from '../harness';
import { spawnRoles, stopAll, type RoleProcess } from '../processes';
import { aggregateReplicas, counterDeltas, sumOf, type MetricSamples } from './metrics';
import { classify, OUTCOMES, type Outcome } from './outcome';
import { openLoop, type Clock, type DispatchTick } from './schedule';
import {
  createOperations, CURRENCY, walletSpecs, type HttpOperation, type LoadWallet, type Operation,
  type OperationSource, type SqsOperation,
} from './scenarios';
import { evaluateInvariants, failingChecks, type Check, type InvariantFacts } from './invariants';
import { databaseFacts, openTransactions, postgresActivity, stuckOutbox, unpublishedOutbox, type RunScope, type SqlRows } from './invariant-queries';
import { renderReport, type EnvironmentInfo, type RunReport, type ScenarioReport, type SqsReport } from './report';
import { rngFrom, shuffle } from './random';
import { summarize, type Summary } from './stats';
import { TERMINAL_STATUSES } from './statuses';
import type { LoadOptions, ScenarioName } from './options';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Counters reported as deltas over each measurement window (summed over every replica). */
const COUNTERS = [
  'wager_transactions_total', 'wager_duplicates_total', 'wager_errors_total', 'wager_lock_conflicts_total',
  'sqs_retries_total', 'sqs_dlq_total', 'outbox_published_total', 'pending_reference_retries_total',
];

/**
 * What differs between scenarios: how their operations reach the system and at what target rate.
 * `queued` scenarios (SQS) are also followed until each message's transaction is terminal.
 */
interface ScenarioDescriptor {
  transport: 'http' | 'sqs';
  rate: (options: LoadOptions) => number;
}

const DESCRIPTORS: Record<ScenarioName, ScenarioDescriptor> = {
  distributed: { transport: 'http', rate: (o) => o.rate },
  hot: { transport: 'http', rate: (o) => o.rate },
  mixed: { transport: 'http', rate: (o) => o.rate },
  sqs: { transport: 'sqs', rate: (o) => o.sqsRate },
};

const clock: Clock = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) };
const sleep = (ms: number) => Bun.sleep(ms);

export interface RunResult {
  passed: boolean;
  checks: Check[];
  reportPath: string;
  report: RunReport;
}

interface Sample {
  label: string;
  outcome: Outcome;
  status: number | null;
  scheduledAt: number;
  completedAt: number;
  latencyMs: number;
  lateMs: number;
  measured: boolean;
}

interface Pending {
  providerId: string;
  sentAt: number;
  measured: boolean;
}

interface Sampler {
  stats: { maxLagMs: number; maxPending: number; maxActive: number; maxWaiting: number; maxDepth: number };
  stop(): Promise<void>;
}

/**
 * Runs the whole experiment against an already-migrated stack: spawns every role
 * as real processes, runs the scenarios in sequence, checks the invariants and
 * writes the report. Does not start the containers (scripts/test-load.sh does).
 */
export async function runLoad(config: AppConfig, options: LoadOptions): Promise<RunResult> {
  const startedAt = new Date();
  const orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  const sqs = new SQSClient({
    region: config.awsRegion,
    endpoint: config.sqsEndpoint,
    maxAttempts: 1,
    credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test' },
  });
  try {
    await orm.getMigrator().up();
    const environment = await readEnvironment(orm, startedAt);
    const processes = (await Promise.all(ROLES.map((role) => spawnRoles(role, options.replicas[role], config)))).flat();
    try {
      const run = new LoadRun(config, options, orm, sqs, processes);
      const outcome = await run.execute();
      const checks = evaluateInvariants(outcome.facts);
      const report: RunReport = {
        options,
        environment,
        scenarios: outcome.scenarios,
        checks,
        finishedAt: new Date().toISOString(),
      };
      const reportPath = writeReport(options.reportDir, startedAt, report);
      return { passed: failingChecks(checks).length === 0, checks, reportPath, report };
    } finally {
      await stopAll('SIGTERM');
    }
  } finally {
    await orm.close(true);
    sqs.destroy();
  }
}

/** Runs `work` now and then every `ms` milliseconds, until the returned `stop` is awaited. */
function every(ms: number, work: () => Promise<void>): () => Promise<void> {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await work();
      await sleep(ms);
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}

/** Best-effort sampling: a failed read leaves the previous maximum in place, and the verdict never depends on it. */
async function sampleBestEffort(read: () => Promise<void>): Promise<void> {
  try {
    await read();
  } catch {
    // sampling is best effort
  }
}

function writeReport(reportDir: string, startedAt: Date, report: RunReport): string {
  const stamp = startedAt.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  const dir = resolve(reportDir, stamp);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'report.md');
  writeFileSync(path, renderReport(report));
  return path;
}

async function readEnvironment(orm: MikroORM, startedAt: Date): Promise<EnvironmentInfo> {
  const [row] = await orm.em.getConnection().execute('select version() as v');
  const compose = readFileSync(join(ROOT, 'compose.test.yml'), 'utf8');
  const images = [...compose.matchAll(/image:\s*(\S+)/g)].map((m) => m[1]!);
  const git = Bun.spawnSync(['git', 'rev-parse', '--short', 'HEAD'], { cwd: ROOT, stdout: 'pipe', stderr: 'ignore' });
  const cpu = cpus();
  return {
    startedAt: startedAt.toISOString(),
    commit: git.exitCode === 0 ? git.stdout.toString().trim() : 'sem git',
    os: `${process.platform} ${release()}`,
    cpu: cpu[0]?.model ?? 'desconhecida',
    cores: cpu.length,
    memoryGb: totalmem() / 2 ** 30,
    bunVersion: Bun.version,
    postgresVersion: String(row?.v ?? 'desconhecido').split(' on ')[0]!,
    postgresImage: images.find((i) => i.startsWith('postgres')) ?? 'desconhecida',
    localstackImage: images.find((i) => i.startsWith('localstack')) ?? 'desconhecida',
  };
}

class LoadRun {
  private readonly apis: RoleProcess[];
  private readonly samples = new Map<ScenarioName, Sample[]>();
  private readonly keyTransactions = new Map<string, Set<string>>();
  private readonly pending = new Map<string, Pending>();
  private readonly terminalTimes: number[] = [];
  private readonly wallets: LoadWallet[] = [];
  private readonly startedAt = new Date();
  private readonly sql: SqlRows = (query, params) => this.orm.em.getConnection().execute(query, params);
  private sqsSent = 0;
  private roundRobin = 0;
  private window = { start: 0, end: 0 };
  private queueUrl = '';
  private dlqUrl = '';

  constructor(
    private readonly config: AppConfig,
    private readonly options: LoadOptions,
    private readonly orm: MikroORM,
    private readonly sqs: SQSClient,
    private readonly processes: RoleProcess[],
  ) {
    this.apis = processes.filter((p) => p.role === 'api');
  }

  async execute(): Promise<{ scenarios: ScenarioReport[]; facts: InvariantFacts }> {
    this.queueUrl = (await this.sqs.send(new GetQueueUrlCommand({ QueueName: this.config.sqsQueueName }))).QueueUrl!;
    this.dlqUrl = (await this.sqs.send(new GetQueueUrlCommand({ QueueName: this.config.sqsDlqName }))).QueueUrl!;

    const scenarios: ScenarioReport[] = [];
    for (const name of this.options.scenarios) {
      const wallets = await this.createWallets(name);
      this.wallets.push(...wallets);
      scenarios.push(await this.runScenario(name, wallets));
    }

    const reconciliation = await this.reconcile();
    const facts = await this.collectFacts(reconciliation);
    return { scenarios, facts };
  }

  private nextApi(): RoleProcess {
    return this.apis[this.roundRobin++ % this.apis.length]!;
  }

  private get scope(): RunScope {
    return { walletIds: this.wallets.map((w) => w.walletId), since: this.startedAt };
  }

  private async createWallets(name: ScenarioName): Promise<LoadWallet[]> {
    const specs = walletSpecs(this.options.seed, name, this.options.wallets);
    const out: LoadWallet[] = [];
    for (let i = 0; i < specs.length; i += 25) {
      const batch = specs.slice(i, i + 25);
      out.push(...await Promise.all(batch.map(async (spec) => {
        const res = await fetch(`${this.nextApi().url}/wallets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ playerId: spec.playerId, initialBalance: { amount: spec.initialBalance, currency: CURRENCY } }),
        });
        if (res.status !== 201) throw new Error(`wallet setup failed: ${res.status} ${await res.text()}`);
        const { id } = (await res.json()) as { id: string };
        return { walletId: id, playerId: spec.playerId, lowFunds: spec.lowFunds };
      })));
    }
    return out;
  }

  /** Every replica of every role (API, consumer, outbox, pending-worker), aggregated by `aggregateReplicas`. */
  private async snapshot(): Promise<MetricSamples> {
    return aggregateReplicas(await Promise.all(
      this.processes.map((p) => scrapeMetrics({ url: p.url, close: async () => undefined })),
    ));
  }

  private async runScenario(name: ScenarioName, wallets: LoadWallet[]): Promise<ScenarioReport> {
    const descriptor = DESCRIPTORS[name];
    const queued = descriptor.transport === 'sqs';
    const { warmupMs, durationMs, drainTimeoutMs } = this.options;
    const rate = descriptor.rate(this.options);
    const total = warmupMs + durationMs;
    const source: OperationSource = createOperations(name, this.options.seed, wallets);
    this.samples.set(name, []);
    const start = clock.now();
    this.window = { start: start + warmupMs, end: start + total };
    const scenarioStart = new Date();

    const beforeSnapshot = sleep(warmupMs).then(() => this.snapshot());
    const afterSnapshot = sleep(total).then(() => this.snapshot());
    const sampler = this.startSampler(queued);
    const stopTracker = queued ? this.startTracker() : undefined;

    try {
      await openLoop({ rate, durationMs: total, start, clock }, (tick) => this.dispatch(name, source(), tick));
      for (const op of source.flush()) {
        await this.dispatch(name, op, { index: -1, scheduledAt: clock.now(), lateMs: 0 });
      }
      const before = await beforeSnapshot;
      const after = await afterSnapshot;
      const scenarioScope: RunScope = { walletIds: this.scope.walletIds, since: scenarioStart };
      const drainMs = await this.waitUntil(
        async () => (await unpublishedOutbox(this.sql, scenarioScope)) === 0 && (!queued || this.pending.size === 0),
        drainTimeoutMs,
      );
      const endPending = await unpublishedOutbox(this.sql, scenarioScope);
      return await this.buildScenarioReport({ name, rate, queued, before, after, sampler, drainMs, endPending });
    } finally {
      await stopTracker?.();
      await sampler.stop();
    }
  }

  private async dispatch(name: ScenarioName, op: Operation, tick: DispatchTick): Promise<void> {
    if (op.channel === 'http') await this.submit(name, op, tick);
    else await this.publish(name, op, tick);
  }

  private isMeasured(scheduledAt: number): boolean {
    return scheduledAt >= this.window.start && scheduledAt < this.window.end;
  }

  private record(name: ScenarioName, sample: { label: string; outcome: Outcome; status: number | null; tick: DispatchTick; completedAt: number }): void {
    this.samples.get(name)!.push({
      label: sample.label,
      outcome: sample.outcome,
      status: sample.status,
      scheduledAt: sample.tick.scheduledAt,
      completedAt: sample.completedAt,
      latencyMs: sample.completedAt - sample.tick.scheduledAt,
      lateMs: sample.tick.lateMs,
      measured: this.isMeasured(sample.tick.scheduledAt),
    });
  }

  private async submit(name: ScenarioName, op: HttpOperation, tick: DispatchTick): Promise<void> {
    let status: number | null = null;
    let payload: Record<string, unknown> | undefined;
    try {
      const res = await fetch(`${this.nextApi().url}/wagering/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': op.idempotencyKey },
        body: JSON.stringify(op.body),
      });
      status = res.status;
      payload = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    } catch {
      status = null;
    }
    const completedAt = clock.now();
    this.record(name, { label: op.label, outcome: classify(status), status, tick, completedAt });
    const txId = payload?.transactionId;
    if (typeof txId === 'string') {
      const seen = this.keyTransactions.get(op.idempotencyKey) ?? new Set<string>();
      seen.add(txId);
      this.keyTransactions.set(op.idempotencyKey, seen);
    }
  }

  private async publish(name: ScenarioName, op: SqsOperation, tick: DispatchTick): Promise<void> {
    let sent = true;
    try {
      await this.sqs.send(new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: op.body,
        MessageGroupId: op.walletId,
        MessageDeduplicationId: op.messageId,
      }));
    } catch {
      sent = false;
    }
    const completedAt = clock.now();
    this.record(name, { label: op.label, outcome: sent ? 'ok' : 'network', status: null, tick, completedAt });
    if (sent) {
      this.sqsSent++;
      this.pending.set(op.externalTransactionId, {
        providerId: op.providerId,
        sentAt: completedAt,
        measured: this.isMeasured(tick.scheduledAt),
      });
    }
  }

  /** Polls each sent SQS message's transaction until it is terminal. Rotates unfinished ones to the back. */
  private startTracker(): () => Promise<void> {
    return every(200, () => this.checkPending());
  }

  private async checkPending(): Promise<void> {
    const batch = [...this.pending.keys()].slice(0, 64);
    await Promise.all(batch.map(async (externalId) => {
      const p = this.pending.get(externalId);
      if (!p) return;
      const terminal = await this.isTerminal(p, externalId);
      this.pending.delete(externalId);
      if (terminal) {
        if (p.measured) this.terminalTimes.push(clock.now() - p.sentAt);
      } else {
        this.pending.set(externalId, p); // back of the map: polled last on the next round
      }
    }));
  }

  private async isTerminal(p: Pending, externalId: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.nextApi().url}/providers/${p.providerId}/wagering/transactions/${externalId}`);
      if (res.status !== 200) return false;
      const body = (await res.json()) as { status?: string };
      return body.status !== undefined && TERMINAL_STATUSES.includes(body.status);
    } catch {
      return false;
    }
  }

  private async queueDepth(url: string): Promise<number> {
    const reply = await this.sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }));
    return Number(reply.Attributes?.ApproximateNumberOfMessages ?? 0)
      + Number(reply.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
  }

  /**
   * Once a second: Postgres activity, the outbox gauges and, when `queued`, the SQS queue depth.
   * The outbox gauges describe the whole database, so one replica is read (summing them over
   * replicas would count the same backlog several times).
   */
  private startSampler(queued: boolean): Sampler {
    const stats = { maxLagMs: 0, maxPending: 0, maxActive: 0, maxWaiting: 0, maxDepth: 0 };
    const sampleOnce = async () => {
      await sampleBestEffort(async () => {
        const activity = await postgresActivity(this.sql);
        stats.maxActive = Math.max(stats.maxActive, activity.active);
        stats.maxWaiting = Math.max(stats.maxWaiting, activity.waiting);
      });
      await sampleBestEffort(async () => {
        const m = await scrapeMetrics({ url: this.processes[0]!.url, close: async () => undefined });
        stats.maxLagMs = Math.max(stats.maxLagMs, sumOf(m, 'outbox_lag_ms'));
        stats.maxPending = Math.max(stats.maxPending, sumOf(m, 'outbox_pending'));
      });
      if (queued) {
        await sampleBestEffort(async () => {
          stats.maxDepth = Math.max(stats.maxDepth, await this.queueDepth(this.queueUrl));
        });
      }
    };
    return { stats, stop: every(1000, sampleOnce) };
  }

  private async waitUntil(cond: () => Promise<boolean>, timeoutMs: number): Promise<number | null> {
    const t0 = clock.now();
    for (;;) {
      if (await cond().catch(() => false)) return clock.now() - t0;
      if (clock.now() - t0 >= timeoutMs) return null;
      await sleep(250);
    }
  }

  private async buildScenarioReport(input: {
    name: ScenarioName;
    rate: number;
    queued: boolean;
    before: MetricSamples;
    after: MetricSamples;
    sampler: Sampler;
    drainMs: number | null;
    endPending: number;
  }): Promise<ScenarioReport> {
    const { name, rate, queued, before, after, sampler, drainMs, endPending } = input;
    const all = this.samples.get(name) ?? [];
    const measured = all.filter((s) => s.measured);
    const latency: Record<string, Summary | null> = {};
    for (const label of new Set(measured.map((s) => s.label))) {
      latency[label] = summarize(measured.filter((s) => s.label === label).map((s) => s.latencyMs));
    }
    const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
    const statuses: Record<string, number> = {};
    for (const s of measured) {
      outcomes[s.outcome]++;
      const key = s.status !== null ? String(s.status) : s.outcome === 'network' ? 'sem resposta' : 'enviada';
      statuses[key] = (statuses[key] ?? 0) + 1;
    }
    const completedInWindow = all.filter(
      (s) => s.outcome !== 'network' && s.completedAt >= this.window.start && s.completedAt < this.window.end,
    ).length;
    const windowS = this.options.durationMs / 1000;
    const delta = (key: string) => (after.get(key) ?? 0) - (before.get(key) ?? 0);
    const latencyCount = delta('wager_processing_latency_ms_count');

    let sqs: SqsReport | undefined;
    if (queued) {
      sqs = {
        sent: this.sqsSent,
        measured: measured.filter((s) => s.outcome === 'ok').length,
        timeToTerminal: summarize(this.terminalTimes),
        queueDepthMax: sampler.stats.maxDepth,
        dlqDepth: await this.queueDepth(this.dlqUrl),
        unterminal: this.pending.size,
      };
    }

    return {
      name,
      rate,
      warmupS: this.options.warmupMs / 1000,
      durationS: windowS,
      dispatched: all.length,
      measuredOps: measured.length,
      completedInWindow,
      throughput: completedInWindow / windowS,
      latency,
      outcomes,
      statuses,
      lateness: summarize(measured.map((s) => s.lateMs)),
      server: {
        deltas: counterDeltas(before, after, COUNTERS),
        meanServerLatencyMs: latencyCount > 0 ? delta('wager_processing_latency_ms_sum') / latencyCount : null,
      },
      outbox: {
        maxLagMs: sampler.stats.maxLagMs,
        endLagMs: after.get('outbox_lag_ms') ?? 0,
        maxPending: sampler.stats.maxPending,
        endPending,
        drainMs,
      },
      postgres: { maxActive: sampler.stats.maxActive, maxLockWaiters: sampler.stats.maxWaiting },
      ...(sqs ? { sqs } : {}),
    };
  }

  /** Reconciles a seeded sample of wallets through the API (read-only, divergence is reported, not fixed). */
  private async reconcile(): Promise<{ checked: number; divergent: number; failed: number }> {
    const size = Math.min(this.options.reconciliationSample, this.wallets.length);
    const picked = shuffle(rngFrom(this.options.seed, 'reconciliation'), this.wallets).slice(0, size);
    let divergent = 0;
    let failed = 0;
    for (const w of picked) {
      try {
        const res = await fetch(`${this.nextApi().url}/wallets/${w.walletId}/reconciliation`, { method: 'POST' });
        const body = (await res.json()) as { consistent?: boolean };
        if (res.status !== 200) failed++;
        else if (body.consistent !== true) divergent++;
      } catch {
        failed++;
      }
    }
    return { checked: picked.length, divergent, failed };
  }

  /** Waits for the reprocessor to close every open transaction, then reads the invariants over this run's data. */
  private async collectFacts(reconciliation: { checked: number; divergent: number; failed: number }): Promise<InvariantFacts> {
    await this.waitUntil(async () => (await openTransactions(this.sql, this.scope)) === 0, this.options.drainTimeoutMs);
    const database = await databaseFacts(this.sql, this.scope);
    if (database.unpublishedOutboxMessages > 0) {
      console.error('outbox messages still unpublished:', JSON.stringify(await stuckOutbox(this.sql, this.scope)));
    }
    const all = [...this.samples.values()].flat();
    return {
      completedOperations: all.filter((s) => s.outcome !== 'network').length,
      ...database,
      divergentIdempotencyKeys: [...this.keyTransactions.values()].filter((set) => set.size > 1).length,
      unexpectedResponses: all.filter((s) => s.outcome === 'unexpected').length,
      reconciliation,
      sqs: { sent: this.sqsSent, unterminal: this.pending.size },
    };
  }
}
