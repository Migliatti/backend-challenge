import { randomUUID } from 'node:crypto';
import { InvalidMoneyError, Money } from '../../domain/money/money';
import { WagerTransaction, WagerTransactionKind } from '../../domain/wallet/wager-transaction';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { payloadHash } from '../../domain/wagering/payload-hash';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_KINDS = new Set<string>([
  WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Loss,
  WagerTransactionKind.Refund, WagerTransactionKind.Rollback,
]);
const REFERENCE_KINDS = new Set<string>([WagerTransactionKind.Refund, WagerTransactionKind.Rollback]);

/**
 * Parses a submitted body (HTTP or SQS data) into a WagerTransaction. Throws WageringError VALIDATION_ERROR for
 * anything the provider must fix; it is shared by the HTTP controller and the SQS consumer.
 */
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
