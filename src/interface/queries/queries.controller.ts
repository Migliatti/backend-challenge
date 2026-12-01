import { UseGuards } from '@nestjs/common';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Controller, Get, HttpException, Param, Query } from '@nestjs/common';
import { FailureCode, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import { QueriesRepository } from '../../infrastructure/queries/queries.repository';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_LEDGER_LIMIT = 50;
export const MAX_LEDGER_LIMIT = 200;

type Row = Record<string, any>;

const money = (cents: string | number | bigint, currency: string) => {
  const c = BigInt(cents);
  return { amount: `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`, currency: String(currency).trim() };
};
const iso = (d: unknown) => (d == null ? null : new Date(d as string).toISOString());

/** Opaque cursor: base64url of a versioned payload; only the server interprets it. */
const encodeCursor = (seq: string) => Buffer.from(`v1:${seq}`).toString('base64url');
function decodeCursor(cursor: string): bigint {
  const m = /^v1:(\d{1,18})$/.exec(Buffer.from(cursor, 'base64url').toString());
  if (!m?.[1]) throw new WageringError(FailureCode.ValidationError, 'Invalid cursor');
  return BigInt(m[1]);
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LEDGER_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1)
    throw new WageringError(FailureCode.ValidationError, 'limit must be a positive integer');
  return Math.min(Number(raw), MAX_LEDGER_LIMIT);
}

const ledgerView = (e: Row) => ({
  id: e.id,
  transactionId: e.transaction_id,
  direction: e.direction,
  amount: money(e.amount_cents, e.currency),
  balanceBefore: money(e.balance_before_cents, e.currency),
  balanceAfter: money(e.balance_after_cents, e.currency),
  createdAt: iso(e.created_at),
});

const txView = (t: Row) => ({
  transactionId: t.id,
  providerId: t.provider_id,
  externalTransactionId: t.external_transaction_id,
  walletId: t.wallet_id,
  playerId: t.player_id,
  roundId: t.round_id,
  gameId: t.game_id,
  kind: t.kind,
  money: money(t.amount_cents, t.currency),
  status: t.status,
  ...(t.failure_code ? { failureCode: t.failure_code } : {}),
  ...(t.reference_external_transaction_id ? { referenceExternalTransactionId: t.reference_external_transaction_id } : {}),
  ...(t.result_balance_cents != null ? { balance: money(t.result_balance_cents, t.currency) } : {}),
  // Retry progress is shown only while the transaction waits for its reference (ticket 42).
  ...(t.status === WagerTransactionStatus.PendingReference
    ? { referenceAttempts: Number(t.reference_attempts), nextReferenceAttemptAt: iso(t.next_reference_attempt_at) }
    : {}),
  createdAt: iso(t.created_at),
  processedAt: iso(t.processed_at),
});

const toHttp = (e: WageringError) => new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
const notFoundTx = () => toHttp(new WageringError(FailureCode.TransactionNotFound, 'Transaction not found'));

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw err instanceof WageringError ? toHttp(err) : err;
  }
}

@UseGuards(ProviderAuthGuard)
@Controller()
export class QueriesController {
  constructor(private readonly repo: QueriesRepository) {}

  @Get('wallets/:walletId/ledger')
  ledger(@Param('walletId') walletId: string, @Query('limit') limit?: string, @Query('cursor') cursor?: string) {
    return guard(async () => {
      const n = parseLimit(limit);
      const after = cursor ? decodeCursor(cursor) : 0n;
      if (!UUID_RE.test(walletId) || !(await this.repo.walletExists(walletId)))
        throw new WageringError(FailureCode.WalletNotFound, 'Wallet not found', OutcomeClass.NotFound);
      const rows = await this.repo.ledgerPage(walletId, after, n);
      const page = rows.slice(0, n);
      return {
        items: page.map(ledgerView),
        nextCursor: page.length > 0 ? encodeCursor(String(page[page.length - 1]!.seq)) : null,
      };
    });
  }

  @Get('wagering/transactions/:transactionId')
  async byId(@Param('transactionId') id: string) {
    const row = UUID_RE.test(id) ? await this.repo.transactionById(id) : undefined;
    if (!row) throw notFoundTx();
    return txView(row);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async byExternal(@Param('providerId') providerId: string, @Param('externalTransactionId') ext: string) {
    const row = await this.repo.transactionByExternal(providerId, ext);
    if (!row) throw notFoundTx();
    return txView(row);
  }
}
