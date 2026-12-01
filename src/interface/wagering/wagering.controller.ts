import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Body, Controller, Headers, HttpException, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { InvalidMoneyError, Money } from '../../domain/money/money';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import {
  FailureCode, HTTP_STATUS_BY_OUTCOME, OutcomeClass, WageringError,
} from '../../domain/wagering/failure-code';
import { payloadHash } from '../../domain/wagering/payload-hash';
import { log } from '../../infrastructure/observability/logger';
import { setLogContext } from '../../infrastructure/observability/correlation';
import { errorClassOf, levelFor } from '../../infrastructure/observability/error-class';
import { metrics, type Channel } from '../../infrastructure/observability/metrics';
import { isLockConflict } from '../../infrastructure/database/sqlstate';
import { WageringRepository, type SubmissionResult } from '../../infrastructure/wagering/wagering.repository';
import { classifyInfraError } from '../../infrastructure/wagering/infra-error';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_KINDS = new Set<string>([
  WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Loss,
  WagerTransactionKind.Refund, WagerTransactionKind.Rollback,
]);
const REFERENCE_KINDS = new Set<string>([WagerTransactionKind.Refund, WagerTransactionKind.Rollback]);

/** Single status map for transaction results; errors use httpStatusForFailure. */
export const HTTP_STATUS_BY_TX_STATUS: Readonly<Record<WagerTransactionStatus, number>> = Object.freeze({
  [WagerTransactionStatus.Processed]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Processed],
  [WagerTransactionStatus.Pending]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Pending],
  [WagerTransactionStatus.PendingReference]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Pending],
  [WagerTransactionStatus.Rejected]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.BusinessRejection],
  [WagerTransactionStatus.Failed]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.PermanentFailure],
});

/** Advisory delay sent with every transient 503 (ticket #24). */
export const RETRY_AFTER_SECONDS = 1;

@UseGuards(ProviderAuthGuard)
@Controller('wagering/transactions')
export class WageringController {
  constructor(private readonly repo: WageringRepository) {}

  @Post()
  async submit(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const started = performance.now();
    try {
      const tx = parseTransaction(key, body);
      setLogContext({ walletId: tx.walletId, providerId: tx.providerId });
      const result = await this.repo.submitTransaction(tx, new Date());
      // The transaction id is the stored one: an idempotent replay returns the original, not tx.id.
      setLogContext({ transactionId: result.transactionId });
      recordOutcome(result, tx, { channel: 'http' }, started);
      res.status(HTTP_STATUS_BY_TX_STATUS[result.status]);
      return view(result);
    } catch (err) {
      recordError(err, { channel: 'http' });
      const http = toHttp(err);
      // Transient (503): nothing was persisted, so the provider may resend the same key after this delay.
      if (http.getStatus() === HTTP_STATUS_BY_OUTCOME[OutcomeClass.TransientFailure]) {
        res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
      }
      throw http;
    }
  }
}

/** Ids of the unit of work (correlationId, messageId) come from the log context, not from here. */
interface SubmissionContext {
  channel: Channel;
}

/** Metrics + structured log for a resolved submission (shared by HTTP and SQS paths). */
export function recordOutcome(r: SubmissionResult, tx: WagerTransaction, ctx: SubmissionContext, startedAt: number): void {
  const durationMs = Math.round(performance.now() - startedAt);
  metrics.wagerProcessingDuration.observe({ channel: ctx.channel, kind: tx.kind }, durationMs / 1000);
  if (r.idempotentReplay) {
    metrics.idempotentReplays.inc({ channel: ctx.channel });
    // On the queue path a replay is a message the inbox or the idempotency key had already seen.
    if (ctx.channel === 'sqs') metrics.inboxDuplicates.inc({ channel: ctx.channel });
  } else {
    metrics.wagerTransactions.inc({
      channel: ctx.channel, kind: tx.kind, status: r.status, failure_code: r.failureCode ?? '',
    });
  }
  log('info', r.idempotentReplay ? 'wager.duplicate' : 'wager.processed', {
    channel: ctx.channel, kind: tx.kind, transactionId: r.transactionId, walletId: tx.walletId, providerId: tx.providerId,
    status: r.status, failureCode: r.failureCode, durationMs,
  });
}

/** The failure code a thrown error is reported with: domain errors carry theirs, anything else is classified. */
export function failureCodeOf(err: unknown): string {
  return err instanceof WageringError ? err.code : classifyInfraError(err).code;
}

export function recordError(err: unknown, ctx: SubmissionContext): void {
  const code = failureCodeOf(err);
  if (isLockConflict(err)) metrics.walletLockTimeouts.inc();
  if (code === FailureCode.IdempotencyConflict) metrics.idempotencyConflicts.inc({ channel: ctx.channel });
  metrics.wagerErrors.inc({ channel: ctx.channel, failure_code: code });
  const errorClass = errorClassOf(err);
  log(levelFor(errorClass), 'wager.failed', { channel: ctx.channel, failureCode: code, errorClass });
}

function view(r: SubmissionResult) {
  return {
    transactionId: r.transactionId,
    status: r.status,
    balance: r.balance?.toJSON() ?? null,
    ...(r.failureCode ? { failureCode: r.failureCode } : {}),
    idempotentReplay: r.idempotentReplay,
  };
}

function toHttp(err: unknown): HttpException {
  const e = err instanceof WageringError ? err : classifyInfraError(err);
  return new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
}

export { classifyInfraError };

export function parseTransaction(key: string | undefined, body: unknown): WagerTransaction {
  const invalid = (msg: string) => new WageringError(FailureCode.ValidationError, msg);
  if (typeof key !== 'string' || key.trim() === '' || key.length > 255)
    throw new WageringError(FailureCode.ValidationError, 'Idempotency-Key header is required');
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (f: string) => {
    const v = b[f];
    if (typeof v !== 'string' || v.trim() === '' || v.length > 255) throw invalid(`${f} must be a non-empty string`);
    return v;
  };
  const kind = str('kind');
  if (kind === WagerTransactionKind.Opening)
    throw new WageringError(FailureCode.ValidationError, 'OPENING is internal and cannot be submitted');
  if (!SUPPORTED_KINDS.has(kind)) throw invalid(`Unsupported kind: ${kind}`);
  const playerId = str('playerId');
  const walletId = str('walletId');
  if (!UUID_RE.test(playerId) || !UUID_RE.test(walletId)) throw invalid('playerId and walletId must be UUIDs');
  const m = b.money as { amount?: unknown; currency?: unknown } | undefined;
  if (typeof m?.amount !== 'string' || typeof m.currency !== 'string')
    throw invalid('money must be { amount: string, currency: string }');
  let money: Money;
  try {
    money = Money.from(m.amount, m.currency);
  } catch (err) {
    if (err instanceof InvalidMoneyError) throw invalid(err.message);
    throw err;
  }
  // LOSS moves no balance (README section 7), so 0.00 is a valid amount; every other kind must be positive.
  if (money.isZero() && kind !== WagerTransactionKind.Loss) throw invalid('money must be positive');

  let referenceExternalTransactionId: string | undefined;
  if (REFERENCE_KINDS.has(kind)) referenceExternalTransactionId = str('referenceExternalTransactionId');
  else if (b.referenceExternalTransactionId !== undefined) referenceExternalTransactionId = str('referenceExternalTransactionId');

  const fields = {
    providerId: str('providerId'),
    externalTransactionId: str('externalTransactionId'),
    playerId: playerId.toLowerCase(),
    walletId: walletId.toLowerCase(),
    roundId: str('roundId'),
    gameId: str('gameId'),
    kind,
    referenceExternalTransactionId,
  };
  const hash = payloadHash({ ...fields, money: money.toJSON() });
  return WagerTransaction.create({
    id: randomUUID(), ...fields, kind: kind as WagerTransactionKind, idempotencyKey: key, payloadHash: hash, money,
    createdAt: new Date(),
  });
}
