import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Controller, Get, HttpCode, HttpException, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { MikroORM } from '@mikro-orm/postgresql';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { log } from '../../infrastructure/observability/logger';
import { metrics, registry } from '../../infrastructure/observability/metrics';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const money = (c: bigint, currency: string) => {
  const sign = c < 0n ? '-' : '';
  const a = c < 0n ? -c : c;
  return { amount: `${sign}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`, currency };
};

/** `/metrics` is operational (scraped like health) and not behind provider auth; reconciliation is. */
@Controller()
export class ObservabilityController {
  constructor(private readonly orm: MikroORM) {}

  /**
   * Compares the stored balance with the one rebuilt from the append-only
   * ledger (sum of credits minus debits). Read-only: divergences are logged,
   * counted and reported, never corrected.
   */
  @UseGuards(ProviderAuthGuard)
  @Post('wallets/:walletId/reconciliation')
  @HttpCode(200)
  async reconcile(@Param('walletId') walletId: string) {
    const conn = this.orm.em.getConnection();
    const [row] = UUID_RE.test(walletId)
      ? await conn.execute(
        `select w.balance_cents, w.currency,
           coalesce(sum(case e.direction when 'CREDIT' then e.amount_cents else -e.amount_cents end), 0) as calc,
           count(e.id) as n
         from wallets w left join wallet_ledger_entries e on e.wallet_id = w.id
         where w.id = ? group by w.id`,
        [walletId],
      )
      : [];
    if (!row) {
      const e = new WageringError(FailureCode.WalletNotFound, 'Wallet not found');
      throw new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
    }
    const currency = String(row.currency).trim();
    const stored = BigInt(row.balance_cents);
    const calculated = BigInt(row.calc);
    const consistent = stored === calculated;
    const checkedEntries = Number(row.n);
    metrics.inc('reconciliations_total');
    if (!consistent) {
      metrics.inc('reconciliation_divergences_total');
      log('error', 'reconciliation.divergence', { walletId, consistent, checkedEntries });
    }
    return {
      walletId,
      storedBalance: money(stored, currency),
      calculatedBalance: money(calculated, currency),
      difference: money(stored - calculated, currency),
      consistent,
      checkedEntries,
    };
  }

  /** Prometheus exposition of this instance; outbox lag is read from the DB at scrape time. */
  @Get('metrics')
  async scrape(@Res({ passthrough: true }) res: Response): Promise<string> {
    const [r] = await this.orm.em.getConnection().execute(
      `select coalesce(extract(epoch from (now() - min(occurred_at))) * 1000, 0) as lag, count(*) as pending
       from outbox_messages where published_at is null`,
    );
    metrics.set('outbox_lag_ms', Math.max(0, Math.round(Number(r?.lag ?? 0))));
    metrics.set('outbox_pending', Number(r?.pending ?? 0));
    res.setHeader('Content-Type', registry.contentType);
    return registry.metrics();
  }
}
