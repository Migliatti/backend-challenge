import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { MikroORM } from '@mikro-orm/postgresql';
import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { APP_CONFIG } from '../../tokens';
import type { AppConfig } from '../../config';

type State = 'up' | 'down';

/** One dependency's readiness: its state and how long the check took, in whole milliseconds. */
interface DependencyCheck {
  state: State;
  latencyMs: number;
}

/** Rejects if `work` has not settled within `ms`; the losing timer is always cleared. */
const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
};

@Controller('health')
export class HealthController {
  constructor(
    private readonly orm: MikroORM,
    private readonly sqs: SQSClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(@Res() res: Response) {
    const [postgres, sqs] = await Promise.all([
      this.timed(() => this.pingPostgres()),
      this.timed(() => this.pingSqs()),
    ]);
    const ok = postgres.state === 'up' && sqs.state === 'up';
    res
      .status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({ status: ok ? 'ok' : 'error', checks: { postgres, sqs } });
  }

  /** Runs one dependency check and reports its state; a failed or timed-out check is `down`. Latency is always measured. */
  private async timed(check: () => Promise<void>): Promise<DependencyCheck> {
    const started = performance.now();
    let state: State = 'up';
    try {
      await check();
    } catch {
      state = 'down';
    }
    return { state, latencyMs: Math.round(performance.now() - started) };
  }

  private async pingPostgres(): Promise<void> {
    await withTimeout(this.orm.em.getConnection().execute('select 1'), this.config.readyTimeoutMs);
  }

  /** The main queue must resolve by name and answer GetQueueAttributes, within one shared budget. */
  private async pingSqs(): Promise<void> {
    const abortSignal = AbortSignal.timeout(this.config.readyTimeoutMs);
    const { QueueUrl } = await this.sqs.send(
      new GetQueueUrlCommand({ QueueName: this.config.sqsQueueName }),
      { abortSignal },
    );
    if (!QueueUrl) throw new Error(`queue ${this.config.sqsQueueName} not found`);
    await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }), { abortSignal });
  }
}
