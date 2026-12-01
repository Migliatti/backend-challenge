import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Process-local operational metrics, backed by prom-client. Exposed in Prometheus
 * text format on `GET /metrics` (see MetricsController).
 * Per-instance by design: an external scraper aggregates across instances.
 * Never used for correctness — only diagnostics.
 *
 * Every metric is declared once, in CATALOG, with a fixed label set. Labels are drawn from
 * ALLOWED_LABELS only: no entity id (walletId, playerId, transactionId...) may become a label,
 * because each distinct value would be a new time series.
 */

export const ALLOWED_LABELS = ['channel', 'kind', 'status', 'failure_code', 'reason', 'result', 'role'] as const;
export type MetricLabel = (typeof ALLOWED_LABELS)[number];

/** Where a submission came from: the HTTP API, the SQS consumer, or the PENDING_REFERENCE worker. */
export type Channel = 'http' | 'sqs' | 'worker';

type Declaration = {
  readonly type: 'counter' | 'gauge' | 'histogram';
  readonly help: string;
  readonly labels: readonly MetricLabel[];
};

export const CATALOG = {
  wager_transactions_total: {
    type: 'counter',
    help: 'Wager Transactions resolved, by channel, kind, status and failure code.',
    labels: ['channel', 'kind', 'status', 'failure_code'],
  },
  wager_errors_total: {
    type: 'counter',
    help: 'Submissions that failed without a Wager Transaction result, by channel and failure code.',
    labels: ['channel', 'failure_code'],
  },
  idempotent_replays_total: {
    type: 'counter',
    help: 'Submissions answered with the stored result of an identical earlier submission.',
    labels: ['channel'],
  },
  inbox_duplicates_total: {
    type: 'counter',
    help: 'Queue messages already present in the inbox, so not applied again.',
    labels: ['channel'],
  },
  idempotency_conflicts_total: {
    type: 'counter',
    help: 'Submissions whose Idempotency-Key was already used with a different payload.',
    labels: ['channel'],
  },
  consumer_retries_total: {
    type: 'counter',
    help: 'Queue messages returned to the queue for another attempt, by reason.',
    labels: ['reason'],
  },
  dlq_messages_total: {
    type: 'counter',
    help: 'Queue messages moved to the dead-letter queue, by reason.',
    labels: ['reason'],
  },
  wallet_lock_wait_seconds: {
    type: 'histogram',
    help: 'Time spent waiting for a Wallet row lock, by channel.',
    labels: ['channel'],
  },
  wallet_lock_timeouts_total: {
    type: 'counter',
    help: 'Wallet row lock waits that ended in a lock timeout, by channel.',
    labels: ['channel'],
  },
  wager_processing_duration_seconds: {
    type: 'histogram',
    help: 'Time to process a submission, by channel and kind.',
    labels: ['channel', 'kind'],
  },
  outbox_pending_events: {
    type: 'gauge',
    help: 'Outbox events not yet published, sampled from the database.',
    labels: [],
  },
  outbox_lag_seconds: {
    type: 'gauge',
    help: 'Age in seconds of the oldest outbox event not yet published, sampled from the database.',
    labels: [],
  },
  outbox_publish_attempts_total: {
    type: 'counter',
    help: 'Outbox publish attempts, by result.',
    labels: ['result'],
  },
  pending_reference_transactions: {
    type: 'gauge',
    help: 'Wager Transactions waiting for their reference, sampled from the database.',
    labels: [],
  },
  pending_reference_attempts_total: {
    type: 'counter',
    help: 'Reference lookups made for PENDING_REFERENCE transactions.',
    labels: [],
  },
  pending_reference_expired_total: {
    type: 'counter',
    help: 'PENDING_REFERENCE transactions given up after the retry budget.',
    labels: [],
  },
  pending_reference_retries_total: {
    type: 'counter',
    help: 'PENDING_REFERENCE lookups that missed the reference and scheduled another attempt.',
    labels: [],
  },
  pending_reference_lease_lost_total: {
    type: 'counter',
    help: 'Pending-worker claims dropped because another claim took the row after the lease ran out.',
    labels: [],
  },
  pending_reference_transient_errors_total: {
    type: 'counter',
    help: 'Pending-worker rows rolled back on a transient error, without consuming an attempt.',
    labels: [],
  },
  wallet_reconciliation_divergence_total: {
    type: 'counter',
    help: 'Reconciliations whose stored balance differs from the ledger.',
    labels: [],
  },
  wallet_reconciliations_total: {
    type: 'counter',
    help: 'Reconciliations run.',
    labels: [],
  },
} as const satisfies Record<string, Declaration>;

export type MetricName = keyof typeof CATALOG;

const withDefaultMetrics = new WeakSet<Registry>();

/**
 * Adds the process metrics (CPU, memory, event loop...) to `target`. Idempotent per registry:
 * prom-client rejects a second registration of the same metric names, so two apps sharing a
 * registry in one process must not both register them.
 */
export function registerDefaultMetrics(target: Registry): void {
  if (withDefaultMetrics.has(target)) return;
  collectDefaultMetrics({ register: target });
  withDefaultMetrics.add(target);
}

/** Builds the catalog's instruments on `target`. The app uses one set, bound to `registry`. */
export function createMetrics(target: Registry) {
  const counter = <L extends MetricLabel = never>(name: MetricName) =>
    new Counter<L>({ name, help: CATALOG[name].help, labelNames: [...CATALOG[name].labels] as L[], registers: [target] });
  const gauge = <L extends MetricLabel = never>(name: MetricName) =>
    new Gauge<L>({ name, help: CATALOG[name].help, labelNames: [...CATALOG[name].labels] as L[], registers: [target] });
  const histogram = <L extends MetricLabel = never>(name: MetricName) =>
    new Histogram<L>({ name, help: CATALOG[name].help, labelNames: [...CATALOG[name].labels] as L[], registers: [target] });

  return {
    wagerTransactions: counter<'channel' | 'kind' | 'status' | 'failure_code'>('wager_transactions_total'),
    wagerErrors: counter<'channel' | 'failure_code'>('wager_errors_total'),
    idempotentReplays: counter<'channel'>('idempotent_replays_total'),
    inboxDuplicates: counter<'channel'>('inbox_duplicates_total'),
    idempotencyConflicts: counter<'channel'>('idempotency_conflicts_total'),
    consumerRetries: counter<'reason'>('consumer_retries_total'),
    dlqMessages: counter<'reason'>('dlq_messages_total'),
    walletLockWait: histogram<'channel'>('wallet_lock_wait_seconds'),
    walletLockTimeouts: counter<'channel'>('wallet_lock_timeouts_total'),
    wagerProcessingDuration: histogram<'channel' | 'kind'>('wager_processing_duration_seconds'),
    outboxPendingEvents: gauge('outbox_pending_events'),
    outboxLagSeconds: gauge('outbox_lag_seconds'),
    outboxPublishAttempts: counter<'result'>('outbox_publish_attempts_total'),
    pendingReferenceTransactions: gauge('pending_reference_transactions'),
    pendingReferenceAttempts: counter('pending_reference_attempts_total'),
    pendingReferenceExpired: counter('pending_reference_expired_total'),
    pendingReferenceRetries: counter('pending_reference_retries_total'),
    pendingReferenceLeaseLost: counter('pending_reference_lease_lost_total'),
    pendingReferenceTransientErrors: counter('pending_reference_transient_errors_total'),
    walletReconciliationDivergence: counter('wallet_reconciliation_divergence_total'),
    walletReconciliations: counter('wallet_reconciliations_total'),
  };
}

/** This process's registry: not the prom-client global one, so it is owned by the app. */
export const registry = new Registry();
registerDefaultMetrics(registry);

export const metrics = createMetrics(registry);
