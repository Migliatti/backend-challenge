import { Inject, Injectable, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { PendingReferenceReprocessor } from '../../application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../infrastructure/wagering/pending-reference.repository';
import { DEFAULT_PENDING_REFERENCE_POLICY } from '../../domain/wagering/pending-reference';

/** Scheduler: runs the PendingReferenceReprocessor every `pendingReferencePollMs` (0 disables). */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly reprocessor: PendingReferenceReprocessor;

  constructor(orm: MikroORM, @Optional() @Inject(APP_CONFIG) private readonly config: AppConfig) {
    const policy = config?.pendingReferencePolicy ?? DEFAULT_PENDING_REFERENCE_POLICY;
    this.reprocessor = new PendingReferenceReprocessor(new PendingReferenceRepository(orm, policy), policy);
  }

  onApplicationBootstrap(): void {
    if ((this.config?.pendingReferencePollMs ?? 0) > 0) this.schedule();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.reprocessor.runOnce().catch(() => undefined).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}
