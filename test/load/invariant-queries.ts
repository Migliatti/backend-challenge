import type { InvariantFacts } from './invariants';
import { BALANCE_EVENT, OPEN_STATUSES, TERMINAL_EVENT } from './statuses';

/** Runs one parameterised SQL statement and returns its rows (`execute` of the ORM connection). */
export type SqlRows = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

/** What the invariant queries are restricted to: this run's wallets, and what happened since `since`. */
export interface RunScope {
  walletIds: readonly string[];
  since: Date;
}

/** The invariants that need the database; the rest are counted in memory by the runner. */
export type DatabaseFacts = Pick<
  InvariantFacts,
  | 'ledgerDriftWallets'
  | 'duplicateLedgerEntries'
  | 'negativeBalanceWallets'
  | 'unpublishedOutboxMessages'
  | 'terminalWithoutOutboxEvent'
  | 'processedWithoutBalanceEvent'
  | 'openTransactions'
>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A list of ids as one Postgres array literal, for `= any(?::uuid[])`. The ORM expands a JS array
 * into a comma list, so the array is passed as a single string. Ids are checked first, because
 * they are not escaped by hand.
 */
export function pgUuidArray(ids: readonly string[]): string {
  for (const id of ids) if (!UUID_RE.test(id)) throw new Error(`unexpected wallet id ${id}`);
  return `{${ids.join(',')}}`;
}

/** Rows that `count(*)` reports as `n`; 0 when the statement returns nothing. */
async function countOf(sql: SqlRows, query: string, params: unknown[] = []): Promise<number> {
  const [row] = await sql(query, params);
  return Number(row?.n ?? 0);
}

/**
 * This run's outbox rows: events whose aggregate is one of its transactions (aggregate = transaction id)
 * or one of its wallets (WalletBalanceChanged), created since `since`. Scoped to the run so rows left
 * by other tests sharing the database never count against it.
 */
const RUN_OUTBOX = `from outbox_messages o
  where o.published_at is null and o.occurred_at >= ?
    and (o.aggregate_id = any(?::text[])
      or o.aggregate_id in (select t.id::text from wager_transactions t where t.wallet_id = any(?::uuid[])))`;

function runOutboxParams(scope: RunScope): unknown[] {
  const wallets = pgUuidArray(scope.walletIds);
  return [scope.since, wallets, wallets];
}

/** This run's outbox rows that no publisher has marked as published yet. */
export function unpublishedOutbox(sql: SqlRows, scope: RunScope): Promise<number> {
  return countOf(sql, `select count(*)::int as n ${RUN_OUTBOX}`, runOutboxParams(scope));
}

/** Up to `limit` of this run's unpublished outbox rows, to explain a failed drain. */
export function stuckOutbox(sql: SqlRows, scope: RunScope, limit = 10): Promise<Array<Record<string, unknown>>> {
  return sql(
    `select o.event_type, o.aggregate_id, o.attempts, o.occurred_at, o.next_attempt_at, now() as checked_at
     ${RUN_OUTBOX} order by o.occurred_at limit ?`,
    [...runOutboxParams(scope), limit],
  );
}

/** Transactions of this run that are still PENDING or PENDING_REFERENCE. */
export function openTransactions(sql: SqlRows, scope: RunScope): Promise<number> {
  return countOf(
    sql,
    `select count(*)::int as n from wager_transactions
      where wallet_id = any(?::uuid[]) and status = any(?::text[])`,
    [pgUuidArray(scope.walletIds), pgTextArray(OPEN_STATUSES)],
  );
}

/** Postgres activity of this database right now: busy connections and connections waiting on a lock. */
export async function postgresActivity(sql: SqlRows): Promise<{ active: number; waiting: number }> {
  const [row] = await sql(
    `select count(*) filter (where state = 'active')::int as active,
            count(*) filter (where wait_event_type = 'Lock')::int as waiting
       from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()`,
  );
  return { active: Number(row?.active ?? 0), waiting: Number(row?.waiting ?? 0) };
}

/**
 * The database facts over this run's wallets, after the drain. Each query returns the number of
 * offending wallets or transactions, so 0 means the invariant holds.
 */
export async function databaseFacts(sql: SqlRows, scope: RunScope): Promise<DatabaseFacts> {
  const ids = pgUuidArray(scope.walletIds);
  const wallets = [ids];

  const ledgerDriftWallets = await countOf(
    sql,
    `select count(*)::int as n from (
       select w.id from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
        where w.id = any(?::uuid[])
        group by w.id, w.balance_cents
       having w.balance_cents <> coalesce(sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end), 0)
     ) drifted`,
    wallets,
  );
  const duplicateLedgerEntries = await countOf(
    sql,
    `select count(*)::int as n from (
       select transaction_id from wallet_ledger_entries where wallet_id = any(?::uuid[])
        group by transaction_id having count(*) > 1
     ) repeated`,
    wallets,
  );
  const negativeBalanceWallets = await countOf(
    sql,
    'select count(*)::int as n from wallets where id = any(?::uuid[]) and balance_cents < 0',
    wallets,
  );

  // Each terminal status that has an event must leave exactly that event, aggregated by the transaction.
  let terminalWithoutOutboxEvent = 0;
  for (const [status, eventType] of Object.entries(TERMINAL_EVENT)) {
    if (eventType === null) continue;
    terminalWithoutOutboxEvent += await countOf(
      sql,
      `select count(*)::int as n from wager_transactions t
         left join outbox_messages o on o.aggregate_id = t.id::text and o.event_type = ?
        where t.wallet_id = any(?::uuid[]) and t.status = ? and o.id is null`,
      [eventType, ids, status],
    );
  }

  // A PROCESSED transaction whose ledger entry moved the balance leaves a WalletBalanceChanged that
  // names it. LOSS moves no money and writes no entry, so it is not expected to have one.
  const processedWithoutBalanceEvent = await countOf(
    sql,
    `select count(distinct t.id)::int as n from wager_transactions t
       join wallet_ledger_entries e on e.transaction_id = t.id and e.balance_before_cents <> e.balance_after_cents
       left join outbox_messages o on o.event_type = ? and o.payload->'data'->>'transactionId' = t.id::text
      where t.wallet_id = any(?::uuid[]) and t.status = 'PROCESSED' and o.id is null`,
    [BALANCE_EVENT, ids],
  );

  return {
    ledgerDriftWallets,
    duplicateLedgerEntries,
    negativeBalanceWallets,
    unpublishedOutboxMessages: await unpublishedOutbox(sql, scope),
    terminalWithoutOutboxEvent,
    processedWithoutBalanceEvent,
    openTransactions: await openTransactions(sql, scope),
  };
}

/** A list of statuses as one Postgres text array literal (the status column is plain text). */
function pgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v}"`).join(',')}}`;
}
