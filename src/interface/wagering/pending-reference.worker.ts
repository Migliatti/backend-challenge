import { Inject, Injectable, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { PendingReferenceReprocessor } from '../../application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../infrastructure/wagering/pending-reference.repository';
import { GAUGE_SAMPLE_MS, schedulePeriodic } from '../../infrastructure/observability/periodic';

/**
 * Scheduler: runs the PendingReferenceReprocessor every `pendingReferencePollMs` (0 disables).
 * The pending-reference gauge is sampled on every instance, whatever the poll interval.
 */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly reference: PendingReferenceRepository;
  private readonly reprocessor: PendingReferenceReprocessor;
  private stopSampling?: () => Promise<void>;

  constructor(orm: MikroORM, @Optional() @Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.reference = new PendingReferenceRepository(orm);
    this.reprocessor = new PendingReferenceReprocessor(this.reference);
  }

  onApplicationBootstrap(): void {
    this.stopSampling = schedulePeriodic(() => this.reference.sampleBacklog(), GAUGE_SAMPLE_MS);
    if ((this.config?.pendingReferencePollMs ?? 0) > 0) this.schedule();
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
      this.running = this.reprocessor.runOnce().catch(() => undefined).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}
