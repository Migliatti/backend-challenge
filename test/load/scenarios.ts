import type { ScenarioName } from './options';
import { formatCents, intBetween, pick, rngFrom, seedTag, uuidFrom } from './random';

/**
 * Operation generators for the four load scenarios. Pure: given a seed and the wallets the
 * runner created, they return the same sequence of requests every time (the order in which
 * they are sent depends on the clock, not on this module).
 */
export const PROVIDER_ID = 'load-provider';
export const CURRENCY = 'BRL';
const GAMES = ['fortune-chimp', 'lucky-ducks', 'sea-quest'] as const;
/** How many recent operations each replay/conflict/reversal pool keeps. */
const POOL_SIZE = 500;
/** Operations between an early reversal and the BET it references (at least). */
const EARLY_DELAY = 5;

export interface WalletSpec {
  playerId: string;
  initialBalance: string;
  /** Wallets that cannot cover a BET of 25.00, so some BETs are rejected on purpose. */
  lowFunds: boolean;
}

export function walletSpecs(seed: string, scenario: ScenarioName, requested: number): WalletSpec[] {
  const count = scenario === 'hot' ? 1 : requested;
  return Array.from({ length: count }, (_, i) => {
    const lowFunds = scenario === 'mixed' && i % 10 === 9;
    return {
      playerId: uuidFrom(seed, `${scenario}:player:${i}`),
      initialBalance: scenario === 'hot' ? '1000000.00' : lowFunds ? '1.00' : '10000.00',
      lowFunds,
    };
  });
}

/** A wallet as created by the API, with the spec it was created from. */
export interface LoadWallet {
  walletId: string;
  playerId: string;
  lowFunds: boolean;
}

/** Body of POST /wagering/transactions (README section 9). */
export interface TransactionBody {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: { amount: string; currency: string };
  referenceExternalTransactionId?: string;
}

/**
 * `new`: first submission. `replay`: the same request again (expect idempotentReplay).
 * `conflict`: same key, different amount (expect 409). `early`: a reversal sent before its reference.
 */
export type Variant = 'new' | 'replay' | 'conflict' | 'early';

export type HttpOperation = { channel: 'http'; label: string; variant: Variant; idempotencyKey: string; body: TransactionBody };
export type SqsOperation = {
  channel: 'sqs';
  label: string;
  messageId: string;
  externalTransactionId: string;
  providerId: string;
  /** Used as the FIFO message group, so each wallet's messages stay ordered. */
  walletId: string;
  /** Serialized README section 10 envelope. */
  body: string;
};
export type Operation = HttpOperation | SqsOperation;

/** The next operation, plus any operations still held back (early reversals whose BET is not sent yet). */
export type OperationSource = (() => Operation) & { flush(): Operation[] };

interface Sent {
  body: TransactionBody;
  cents: number;
}

const keyOf = (b: TransactionBody) => `${b.providerId}:${b.externalTransactionId}`;

function push<T>(list: T[], item: T): void {
  list.push(item);
  if (list.length > POOL_SIZE) list.shift();
}

/**
 * Returns the next-operation function for `scenario`. `now` stamps the SQS envelopes.
 */
export function createOperations(
  scenario: ScenarioName,
  seed: string,
  wallets: readonly LoadWallet[],
  now: () => Date = () => new Date(),
): OperationSource {
  if (wallets.length === 0) throw new Error('createOperations needs at least one wallet');
  const rng = rngFrom(seed, `operations:${scenario}`);
  const prefix = `${seedTag(seed)}-${scenario}`;
  const pool = scenario === 'hot' ? [wallets[0]!] : wallets;
  const lowFunds = wallets.filter((w) => w.lowFunds);
  let counter = 0;
  const nextId = () => `${prefix}-${++counter}`;
  const anyWallet = () => pick(rng, pool);
  const between = (min: number, max: number) => intBetween(rng, min, max);

  const newBody = (kind: string, w: LoadWallet, cents: number): TransactionBody => {
    const externalTransactionId = nextId();
    return {
      providerId: PROVIDER_ID,
      externalTransactionId,
      playerId: w.playerId,
      walletId: w.walletId,
      roundId: `round-${externalTransactionId}`,
      gameId: pick(rng, GAMES),
      kind,
      money: { amount: formatCents(cents), currency: CURRENCY },
    };
  };

  /** A REFUND or ROLLBACK for `ref`: same provider, player, wallet and round, same amount. */
  const reversalOf = (kind: string, ref: TransactionBody, cents: number): TransactionBody => ({
    providerId: ref.providerId,
    externalTransactionId: nextId(),
    playerId: ref.playerId,
    walletId: ref.walletId,
    roundId: ref.roundId,
    gameId: ref.gameId,
    kind,
    money: { amount: formatCents(cents), currency: CURRENCY },
    referenceExternalTransactionId: ref.externalTransactionId,
  });

  const httpOp = (kind: string, variant: Variant, body: TransactionBody): Operation => ({
    channel: 'http',
    label: variant === 'new' ? kind : variant === 'early' ? `${kind} early` : `${kind} ${variant}`,
    variant,
    idempotencyKey: keyOf(body),
    body,
  });

  const sqsOp = (kind: string, body: TransactionBody): Operation => {
    const messageId = `${body.externalTransactionId}-msg`;
    const data = { ...body, idempotencyKey: keyOf(body) };
    return {
      channel: 'sqs',
      label: kind,
      messageId,
      externalTransactionId: body.externalTransactionId,
      providerId: body.providerId,
      walletId: body.walletId,
      body: JSON.stringify({ messageId, type: 'WagerTransactionRequested', occurredAt: now().toISOString(), data }),
    };
  };

  const cents = (kind: string) => (kind === 'BET' ? between(100, 2500) : kind === 'WIN' ? between(100, 6000) : between(0, 2500));

  const withFlush = (next: () => Operation, flush: () => Operation[] = () => []): OperationSource =>
    Object.assign(next, { flush });

  if (scenario === 'distributed' || scenario === 'hot') {
    return withFlush(() => {
      const kind = rng() < 0.6 ? 'BET' : 'WIN';
      return httpOp(kind, 'new', newBody(kind, anyWallet(), cents(kind)));
    });
  }

  if (scenario === 'sqs') {
    return withFlush(() => {
      const r = rng();
      const kind = r < 0.5 ? 'BET' : r < 0.85 ? 'WIN' : 'LOSS';
      return sqsOp(kind, newBody(kind, anyWallet(), cents(kind)));
    });
  }

  // mixed: every path of the wagering API, in one stream.
  const replayable: Array<Sent & { kind: string }> = [];
  const reversibles: Sent[] = [];
  const bets: Sent[] = [];
  const deferred: Array<{ dueAt: number; body: TransactionBody; cents: number }> = [];
  let step = 0;

  const remember = (body: TransactionBody, c: number) => {
    push(replayable, { body, cents: c, kind: body.kind });
    if (body.kind === 'BET' || body.kind === 'WIN') push(reversibles, { body, cents: c });
    if (body.kind === 'BET') push(bets, { body, cents: c });
  };

  const releaseDeferred = (d: { body: TransactionBody; cents: number }): Operation => {
    remember(d.body, d.cents);
    return httpOp('BET', 'new', d.body);
  };

  return withFlush(
    () => {
      step++;
      const due = deferred[0];
      if (due && due.dueAt <= step) {
        deferred.shift();
        return releaseDeferred(due);
      }

      const r = rng();
      if (r < 0.03 && replayable.length > 0) {
        const s = pick(rng, replayable);
        return httpOp(s.kind, 'replay', s.body);
      }
      if (r < 0.05 && replayable.length > 0) {
        const s = pick(rng, replayable);
        const changed: TransactionBody = { ...s.body, money: { amount: formatCents(s.cents + 1), currency: CURRENCY } };
        return httpOp(s.kind, 'conflict', changed);
      }
      if (r < 0.11 && bets.length > 0) {
        const ref = pick(rng, bets);
        const refund = reversalOf('REFUND', ref.body, ref.cents);
        push(replayable, { body: refund, cents: ref.cents, kind: 'REFUND' });
        return httpOp('REFUND', 'new', refund);
      }
      if (r < 0.13 && reversibles.length > 0) {
        const ref = pick(rng, reversibles);
        const rollback = reversalOf('ROLLBACK', ref.body, ref.cents);
        push(replayable, { body: rollback, cents: ref.cents, kind: 'ROLLBACK' });
        return httpOp('ROLLBACK', 'new', rollback);
      }
      if (r < 0.15) {
        // Reversal first, its BET a few operations later: the API parks the reversal as PENDING_REFERENCE.
        const betCents = between(100, 2500);
        const bet = newBody('BET', anyWallet(), betCents);
        deferred.push({ dueAt: step + EARLY_DELAY + deferred.length, body: bet, cents: betCents });
        return httpOp('REFUND', 'early', reversalOf('REFUND', bet, betCents));
      }

      const x = rng();
      if (x < 0.55) {
        const useLow = lowFunds.length > 0 && rng() < 0.15;
        const w = useLow ? pick(rng, lowFunds) : anyWallet();
        const c = useLow ? 2500 : between(100, 2500);
        const body = newBody('BET', w, c);
        remember(body, c);
        return httpOp('BET', 'new', body);
      }
      if (x < 0.85) {
        const c = between(100, 6000);
        const body = newBody('WIN', anyWallet(), c);
        remember(body, c);
        return httpOp('WIN', 'new', body);
      }
      const c = between(0, 2500);
      const body = newBody('LOSS', anyWallet(), c);
      push(replayable, { body, cents: c, kind: 'LOSS' });
      return httpOp('LOSS', 'new', body);
    },
    () => deferred.splice(0).map(releaseDeferred),
  );
}
