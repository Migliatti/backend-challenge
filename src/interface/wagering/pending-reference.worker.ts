import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { PendingReferenceReprocessor } from '../../application/wagering/pending-reference.reprocessor';
import { MikroORM } from '@mikro-orm/postgresql';
import { PendingReferenceRepository } from '../../infrastructure/wagering/pending-reference.repository';
import { GAUGE_SAMPLE_MS, schedulePeriodic } from '../../infrastructure/observability/periodic';
import { log } from '../../infrastructure/observability/logger';
import { runWithLogContext } from '../../infrastructure/observability/correlation';
import { randomUUID } from 'node:crypto';

/**
 * Scheduler: runs the PendingReferenceReprocessor every `pendingReferencePollMs` (0 disables). The
 * reprocessor is wired by the composition root (createPendingReferenceReprocessor in app.factory.ts).
 * A sweep that fails permanently is logged, not dropped silently.
 * The pending-reference gauge is sampled on every instance, whatever the poll interval.
 */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly reference: PendingReferenceRepository;
  private stopSampling?: () => Promise<void>;

  constructor(
    private readonly reprocessor: PendingReferenceReprocessor,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    orm: MikroORM,
  ) {
    // Read-only use: the pending-reference gauge is sampled on every instance, whatever the poll interval.
    this.reference = new PendingReferenceRepository(orm, config.wagerLockTimeoutMs);
  }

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
      this.running = runWithLogContext({ correlationId: randomUUID() }, () => this.reprocessor.runOnce()).catch((error: unknown) => {
        // Only the error's code is logged: its message may echo database values.
        log('error', 'pending_reference.sweep_failed', {
          error: (error as { code?: string })?.code ?? 'Error', errorClass: 'permanent',
        });
      }).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}
