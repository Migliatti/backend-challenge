import { Inject, Injectable, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { PendingReferenceReprocessor } from '../../application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../infrastructure/wagering/pending-reference.repository';
import { DEFAULT_PENDING_REFERENCE_POLICY } from '../../domain/wagering/pending-reference';
import { DEFAULT_WAGER_LOCK_TIMEOUT_MS } from '../../config';
import { log } from '../../infrastructure/observability/logger';

/**
 * Scheduler: runs the PendingReferenceReprocessor every `pendingReferencePollMs` (0 disables), leasing
 * `pendingReferenceBatchSize` rows per sweep. A sweep that fails permanently is logged, not dropped silently.
 */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly reprocessor: PendingReferenceReprocessor;

  constructor(orm: MikroORM, @Optional() @Inject(APP_CONFIG) private readonly config: AppConfig) {
    const policy = config?.pendingReferencePolicy ?? DEFAULT_PENDING_REFERENCE_POLICY;
    const repository = new PendingReferenceRepository(orm, policy, config?.wagerLockTimeoutMs ?? DEFAULT_WAGER_LOCK_TIMEOUT_MS);
    this.reprocessor = new PendingReferenceReprocessor(repository, policy, config?.pendingReferenceBatchSize);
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
      this.running = this.reprocessor.runOnce().catch((error: unknown) => {
        // Only the error's code is logged: its message may echo database values.
        log('error', 'pending_reference.sweep_failed', { error: (error as { code?: string })?.code ?? 'Error' });
      }).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}
