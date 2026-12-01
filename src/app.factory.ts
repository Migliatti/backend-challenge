import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication, type LoggerService, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from './config';
import { correlationIdFrom, runWithCorrelationId } from './infrastructure/observability/correlation';
import { createJsonLogger, PinoLoggerService } from './infrastructure/observability/nest-logger';
import { ormConfig } from './infrastructure/database/mikro-orm.config';
import { HealthController } from './interface/health/health.controller';
import { WalletsController } from './interface/wallets/wallets.controller';
import { WalletRepository } from './infrastructure/wallets/wallet.repository';
import { WageringController } from './interface/wagering/wagering.controller';
import { WageringRepository } from './infrastructure/wagering/wagering.repository';
import { OutboxWorker } from './interface/outbox/outbox.worker';
import { WagerConsumerWorker } from './interface/wagering/wagering.consumer.worker';
import { PendingReferenceWorker } from './interface/wagering/pending-reference.worker';
import { QueriesController } from './interface/queries/queries.controller';
import { QueriesRepository } from './infrastructure/queries/queries.repository';
import { ObservabilityController } from './interface/observability/observability.controller';
import { APP_CONFIG } from './tokens';
import { AllowAllProviderIdentity, PROVIDER_IDENTITY, ProviderAuthGuard } from './interface/auth/provider-auth.guard';

@Module({})
class AppModule {
  static forConfig(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [MikroOrmModule.forRoot(ormConfig(config.databaseUrl))],
      controllers: [HealthController, WalletsController, WageringController, QueriesController, ObservabilityController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: PROVIDER_IDENTITY, useClass: AllowAllProviderIdentity },
        ProviderAuthGuard,
        WalletRepository,
        WageringRepository,
        OutboxWorker,
        WagerConsumerWorker,
        PendingReferenceWorker,
        QueriesRepository,
        {
          provide: SQSClient,
          useFactory: () =>
            new SQSClient({
              region: config.awsRegion,
              endpoint: config.sqsEndpoint,
              maxAttempts: 1,
              credentials: {
                accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
                secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
              },
            }),
        },
      ],
    };
  }
}

export async function createApp(
  config: AppConfig,
  options: { logger?: LoggerService | LogLevel[] | false } = {},
): Promise<INestApplication> {
  const logger = options.logger === undefined ? new PinoLoggerService(createJsonLogger()) : options.logger;
  const app = await NestFactory.create(AppModule.forConfig(config), { logger });
  // Every response carries the request's correlation id; logs written while handling it carry it too.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const correlationId = correlationIdFrom(req.headers['x-correlation-id']);
    res.setHeader('x-correlation-id', correlationId);
    runWithCorrelationId(correlationId, () => next());
  });
  app.enableShutdownHooks();
  return app;
}
