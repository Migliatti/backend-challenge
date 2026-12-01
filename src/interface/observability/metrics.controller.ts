import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { registry } from '../../infrastructure/observability/metrics';

/**
 * `/metrics` is operational (scraped like health) and not behind provider auth. Every role serves it.
 * Gauges that mirror the database are sampled periodically by the role that owns them, not per scrape.
 */
@Controller()
export class MetricsController {
  /** Prometheus exposition of this instance. */
  @Get('metrics')
  async scrape(@Res({ passthrough: true }) res: Response): Promise<string> {
    res.setHeader('Content-Type', registry.contentType);
    return registry.metrics();
  }
}
