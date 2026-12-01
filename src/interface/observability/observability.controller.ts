import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Controller, HttpCode, HttpException, Param, Post, UseGuards } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { FailureCode, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import { log } from '../../infrastructure/observability/logger';
import { metrics } from '../../infrastructure/observability/metrics';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const money = (c: bigint, currency: string) => {
  const sign = c < 0n ? '-' : '';
  const a = c < 0n ? -c : c;
  return { amount: `${sign}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`, currency };
};

/** Business-facing reconciliation (behind provider auth). `/metrics` lives in MetricsController. */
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
      const e = new WageringError(FailureCode.WalletNotFound, 'Wallet not found', OutcomeClass.NotFound);
      throw new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
    }
    const currency = String(row.currency).trim();
    const stored = BigInt(row.balance_cents);
    const calculated = BigInt(row.calc);
    const consistent = stored === calculated;
    const checkedEntries = Number(row.n);
    metrics.walletReconciliations.inc();
    if (!consistent) {
      metrics.walletReconciliationDivergence.inc();
      // The sign of the difference only: the balances and the amount never reach the log. No errorClass: nothing is classified.
      log('error', 'reconciliation.divergence', {
        walletId, consistent, checkedEntries, differenceSign: stored > calculated ? 'positive' : 'negative',
      });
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

}
