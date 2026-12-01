import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { PendingReferenceReprocessor } from '../../application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../infrastructure/wagering/pending-reference.repository';
import { GAUGE_SAMPLE_MS, schedulePeriodic } from '../../infrastructure/observability/periodic';
import { log } from '../../infrastructure/observability/logger';
import { runUnitOfWork } from '../../infrastructure/observability/correlation';
import { errorClassOf, levelFor } from '../../infrastructure/observability/error-class';

/**
 * Scheduler: runs the PendingReferenceReprocessor every `pendingReferencePollMs` (0 disables). The
 * reprocessor and the repository it samples are wired by the composition root (app.factory.ts), so this
 * worker and the sweeps share one repository. A sweep that fails permanently is logged, not dropped silently.
 * The pending-reference gauge is sampled on every instance, whatever the poll interval.
 */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private stopSampling?: () => Promise<void>;

  constructor(
    private readonly reprocessor: PendingReferenceReprocessor,
    private readonly reference: PendingReferenceRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    this.stopSampling = schedulePeriodic(() => this.reference.sampleBacklog(), GAUGE_SAMPLE_MS);
    if (this.config.pendingReferencePollMs > 0) this.schedule();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.stopSampling?.();
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      // One sweep is one unit of work. Only permanent errors reach here: transient ones are retried per row.
      this.running = runUnitOfWork(() => this.reprocessor.runOnce(), (error) => {
        // Only the class is logged, never the message: it may echo database values.
        const errorClass = errorClassOf(error);
        log(levelFor(errorClass), 'pending_reference.sweep_failed', { errorClass });
      }).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}
