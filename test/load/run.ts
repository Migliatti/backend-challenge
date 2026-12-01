import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GetQueueAttributesCommand, GetQueueUrlCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ROLES, type AppConfig, type Role } from '../../src/config';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { scrapeMetrics } from '../harness';
import { spawnRoles, stopAll, type RoleProcess } from '../processes';
import { mergeSamples, sumOf, type MetricSamples } from './metrics';
import { classify, OUTCOMES, type Outcome } from './outcome';
import { openLoop, type Clock, type DispatchTick } from './schedule';
import {
  createOperations, CURRENCY, walletSpecs, type HttpOperation, type LoadWallet, type Operation,
  type OperationSource, type SqsOperation,
} from './scenarios';
import { evaluateInvariants, type Check, type InvariantFacts } from './invariants';
import { renderReport, type EnvironmentInfo, type RunReport, type ScenarioReport, type SqsReport } from './report';
import { rngFrom, shuffle } from './random';
import { summarize, type Summary } from './stats';
import type { LoadOptions, ScenarioName } from './options';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TERMINAL = new Set(['PROCESSED', 'REJECTED', 'FAILED']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Counters reported as deltas over each measurement window (summed over replicas). */
const COUNTERS = [
  'wager_transactions_total', 'wager_duplicates_total', 'wager_errors_total', 'wager_lock_conflicts_total',
  'sqs_retries_total', 'sqs_dlq_total', 'outbox_published_total', 'pending_reference_retries_total',
];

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
      return { passed: checks.every((c) => c.passed), checks, reportPath, report };
    } finally {
      await stopAll('SIGTERM');
    }
  } finally {
    await orm.close(true);
    sqs.destroy();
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

function counterDeltas(before: MetricSamples, after: MetricSamples): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of after) {
    if (!COUNTERS.includes(key.split('{')[0]!)) continue;
    const delta = value - (before.get(key) ?? 0);
    if (delta !== 0) out[key] = delta;
  }
  return out;
}

class LoadRun {
  private readonly apis: RoleProcess[];
  private readonly samples = new Map<ScenarioName, Sample[]>();
  private readonly keyTransactions = new Map<string, Set<string>>();
  private readonly pending = new Map<string, Pending>();
  private readonly terminalTimes: number[] = [];
  private sqsSent = 0;
  private rr = 0;
  private window = { start: 0, end: 0 };
  private current: ScenarioName = 'distributed';
  private queueUrl = '';
  private dlqUrl = '';
  private readonly wallets: LoadWallet[] = [];
  private readonly startedAt = new Date();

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
    return this.apis[this.rr++ % this.apis.length]!;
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

  private async snapshot(): Promise<MetricSamples> {
    return mergeSamples(await Promise.all(
      this.processes.map((p) => scrapeMetrics({ url: p.url, close: async () => undefined })),
    ));
  }

  private async runScenario(name: ScenarioName, wallets: LoadWallet[]): Promise<ScenarioReport> {
    const o = this.options;
    const rate = name === 'sqs' ? o.sqsRate : o.rate;
    const total = o.warmupMs + o.durationMs;
    const gen: OperationSource = createOperations(name, o.seed, wallets);
    this.current = name;
    this.samples.set(name, []);
    const start = clock.now();
    this.window = { start: start + o.warmupMs, end: start + total };
    const scenarioStart = new Date();

    const beforeP = sleep(o.warmupMs).then(() => this.snapshot());
    const afterP = sleep(total).then(() => this.snapshot());
    const sampler = this.startSampler(name);
    const stopTracker = name === 'sqs' ? this.startTracker() : undefined;

    try {
      await openLoop({ rate, durationMs: total, start, clock }, (tick) => this.dispatch(name, gen(), tick));
      for (const op of gen.flush()) {
        await this.dispatch(name, op, { index: -1, scheduledAt: clock.now(), lateMs: 0 });
      }
      const before = await beforeP;
      const after = await afterP;
      const drainMs = await this.waitUntil(
        async () => (await this.outboxUnpublished(scenarioStart)) === 0 && (name !== 'sqs' || this.pending.size === 0),
        o.drainTimeoutMs,
      );
      const endPending = await this.outboxUnpublished(scenarioStart);
      return await this.buildScenarioReport(name, before, after, sampler, drainMs, endPending);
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
    this.record(name, {
      label: op.label,
      outcome: classify(status),
      status,
      scheduledAt: tick.scheduledAt,
      completedAt,
      latencyMs: completedAt - tick.scheduledAt,
      lateMs: tick.lateMs,
      measured: this.isMeasured(tick.scheduledAt),
    });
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
    const measured = this.isMeasured(tick.scheduledAt);
    this.record(name, {
      label: op.label,
      outcome: sent ? 'ok' : 'network',
      status: null,
      scheduledAt: tick.scheduledAt,
      completedAt,
      latencyMs: completedAt - tick.scheduledAt,
      lateMs: tick.lateMs,
      measured,
    });
    if (sent) {
      this.sqsSent++;
      this.pending.set(op.externalTransactionId, { providerId: op.providerId, sentAt: completedAt, measured });
    }
  }

  private record(name: ScenarioName, sample: Sample): void {
    this.samples.get(name)!.push(sample);
  }

  /** Polls each sent SQS message's transaction until it is terminal. Rotates unfinished ones to the back. */
  private startTracker(): () => Promise<void> {
    let stopped = false;
    const loop = (async () => {
      while (!stopped) {
        await this.checkPending();
        await sleep(200);
      }
    })();
    return async () => {
      stopped = true;
      await loop;
    };
  }

  private async checkPending(): Promise<void> {
    const batch = [...this.pending.keys()].slice(0, 64);
    await Promise.all(batch.map(async (externalId) => {
      const p = this.pending.get(externalId);
      if (!p) return;
      let terminal = false;
      try {
        const res = await fetch(`${this.nextApi().url}/providers/${p.providerId}/wagering/transactions/${externalId}`);
        if (res.status === 200) {
          const body = (await res.json()) as { status?: string };
          terminal = body.status !== undefined && TERMINAL.has(body.status);
        }
      } catch {
        terminal = false;
      }
      if (terminal) {
        this.pending.delete(externalId);
        if (p.measured) this.terminalTimes.push(clock.now() - p.sentAt);
      } else {
        this.pending.delete(externalId);
        this.pending.set(externalId, p);
      }
    }));
  }

  private async queueDepth(url: string): Promise<number> {
    const r = await this.sqs.send(new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }));
    return Number(r.Attributes?.ApproximateNumberOfMessages ?? 0) + Number(r.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0);
  }

  /**
   * Once a second: Postgres activity, outbox gauges (database-wide, read from one replica)
   * and, in the SQS scenario, the main queue depth.
   */
  private startSampler(name: ScenarioName): Sampler {
    const stats = { maxLagMs: 0, maxPending: 0, maxActive: 0, maxWaiting: 0, maxDepth: 0 };
    let stopped = false;
    const sampleOnce = async () => {
      try {
        const [row] = await this.orm.em.getConnection().execute(
          `select count(*) filter (where state = 'active')::int as active,
                  count(*) filter (where wait_event_type = 'Lock')::int as waiting
             from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`,
        );
        stats.maxActive = Math.max(stats.maxActive, Number(row?.active ?? 0));
        stats.maxWaiting = Math.max(stats.maxWaiting, Number(row?.waiting ?? 0));
      } catch {
        // sampling is best effort; the run's verdict does not depend on it
      }
      try {
        const m = await scrapeMetrics({ url: this.apis[0]!.url, close: async () => undefined });
        stats.maxLagMs = Math.max(stats.maxLagMs, sumOf(m, 'outbox_lag_ms'));
        stats.maxPending = Math.max(stats.maxPending, sumOf(m, 'outbox_pending'));
      } catch {
        // as above
      }
      if (name === 'sqs') {
        try {
          stats.maxDepth = Math.max(stats.maxDepth, await this.queueDepth(this.queueUrl));
        } catch {
          // as above
        }
      }
    };
    const loop = (async () => {
      while (!stopped) {
        await sampleOnce();
        await sleep(1000);
      }
    })();
    return {
      stats,
      stop: async () => {
        stopped = true;
        await loop;
      },
    };
  }

  private async waitUntil(cond: () => Promise<boolean>, timeoutMs: number): Promise<number | null> {
    const t0 = clock.now();
    for (;;) {
      if (await cond().catch(() => false)) return clock.now() - t0;
      if (clock.now() - t0 >= timeoutMs) return null;
      await sleep(250);
    }
  }

  private async outboxUnpublished(since: Date): Promise<number> {
    const [row] = await this.orm.em.getConnection().execute(
      'select count(*)::int as n from outbox_messages where published_at is null and occurred_at >= ?',
      [since],
    );
    return Number(row?.n ?? 0);
  }

  private walletIdList(): string {
    return this.wallets.map((w) => {
      if (!UUID_RE.test(w.walletId)) throw new Error(`unexpected wallet id ${w.walletId}`);
      return `'${w.walletId}'`;
    }).join(',');
  }

  private async openTransactions(): Promise<number> {
    const [row] = await this.orm.em.getConnection().execute(
      `select count(*)::int as n from wager_transactions
        where wallet_id in (${this.walletIdList()}) and status in ('PENDING', 'PENDING_REFERENCE')`,
    );
    return Number(row?.n ?? 0);
  }

  private async buildScenarioReport(
    name: ScenarioName,
    before: MetricSamples,
    after: MetricSamples,
    sampler: Sampler,
    drainMs: number | null,
    endPending: number,
  ): Promise<ScenarioReport> {
    const all = this.samples.get(name) ?? [];
    const measured = all.filter((s) => s.measured);
    const labels = [...new Set(measured.map((s) => s.label))];
    const latency: Record<string, Summary | null> = {};
    for (const label of labels) {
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

    const sumD = (after.get('wager_processing_latency_ms_sum') ?? 0) - (before.get('wager_processing_latency_ms_sum') ?? 0);
    const countD = (after.get('wager_processing_latency_ms_count') ?? 0) - (before.get('wager_processing_latency_ms_count') ?? 0);

    let sqs: SqsReport | undefined;
    if (name === 'sqs') {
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
      rate: name === 'sqs' ? this.options.sqsRate : this.options.rate,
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
        deltas: counterDeltas(before, after),
        meanServerLatencyMs: countD > 0 ? sumD / countD : null,
      },
      outbox: {
        maxLagMs: sampler.stats.maxLagMs,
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
    await this.waitUntil(async () => (await this.openTransactions()) === 0, this.options.drainTimeoutMs);
    const conn = this.orm.em.getConnection();
    const ids = this.walletIdList();
    /** Number of rows a list query returns (one per offending wallet or transaction). */
    const rowsOf = async (sql: string) => (await conn.execute(sql)).length;

    const drift = await rowsOf(
      `select w.id from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
        where w.id in (${ids}) group by w.id, w.balance_cents
        having w.balance_cents <> coalesce(sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end), 0)`,
    );
    const duplicates = await rowsOf(
      `select transaction_id from wallet_ledger_entries where wallet_id in (${ids})
        group by transaction_id having count(*) > 1`,
    );
    const negative = await rowsOf(`select id from wallets where id in (${ids}) and balance_cents < 0`);
    const [missing] = await conn.execute(
      `select count(distinct t.id)::int as n from wager_transactions t
         left join outbox_messages o on o.aggregate_id = t.id::text
        where t.wallet_id in (${ids}) and t.status in ('PROCESSED', 'REJECTED', 'FAILED') and o.id is null`,
    );
    const unpublished = await this.outboxUnpublished(this.startedAt);

    const divergentKeys = [...this.keyTransactions.values()].filter((set) => set.size > 1).length;
    const all = [...this.samples.values()].flat();
    const sqsSent = this.sqsSent;
    return {
      completedOperations: all.filter((s) => s.outcome !== 'network').length,
      ledgerDriftWallets: drift,
      duplicateLedgerEntries: duplicates,
      negativeBalanceWallets: negative,
      unpublishedOutboxMessages: unpublished,
      terminalWithoutOutboxEvent: Number(missing?.n ?? 0),
      openTransactions: await this.openTransactions(),
      divergentIdempotencyKeys: divergentKeys,
      unexpectedResponses: all.filter((s) => s.outcome === 'unexpected').length,
      reconciliation,
      sqs: { sent: sqsSent, unterminal: this.pending.size },
    };
  }
}
