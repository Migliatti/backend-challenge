import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import { MikroORM } from '@mikro-orm/postgresql';
import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { APP_CONFIG } from '../../tokens';
import type { AppConfig } from '../../config';

type Status = 'up' | 'down';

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
    const [postgres, sqs] = await Promise.all([this.checkPostgres(), this.checkSqs()]);
    const ok = postgres === 'up' && sqs === 'up';
    res
      .status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({ status: ok ? 'ok' : 'error', checks: { postgres, sqs } });
  }

  private async checkPostgres(): Promise<Status> {
    try {
      await this.orm.em.getConnection().execute('select 1');
      return 'up';
    } catch {
      return 'down';
    }
  }

  private async checkSqs(): Promise<Status> {
    try {
      await this.sqs.send(new GetQueueUrlCommand({ QueueName: this.config.sqsQueueName }), {
        abortSignal: AbortSignal.timeout(this.config.sqsReadyTimeoutMs),
      });
      return 'up';
    } catch {
      return 'down';
    }
  }
}
