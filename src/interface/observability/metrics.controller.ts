import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { MikroORM } from '@mikro-orm/postgresql';
import { metrics, registry } from '../../infrastructure/observability/metrics';

/** `/metrics` is operational (scraped like health) and not behind provider auth. Every role serves it. */
@Controller()
export class MetricsController {
  constructor(private readonly orm: MikroORM) {}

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
