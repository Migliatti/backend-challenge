import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication, type LoggerService, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from './config';
import { ormConfig } from './database/mikro-orm.config';
import { HealthController } from './health/health.controller';
import { WalletsController } from './wallets/wallets.controller';
import { WalletRepository } from './wallets/wallet.repository';
import { WageringController } from './wagering/wagering.controller';
import { WageringRepository } from './wagering/wagering.repository';
import { OutboxWorker } from './outbox/outbox.worker';
import { WagerConsumerWorker } from './wagering/wagering.consumer.worker';
import { PendingReferenceWorker } from './wagering/pending-reference.reprocessor';
import { QueriesController } from './queries/queries.controller';
import { QueriesRepository } from './queries/queries.repository';
import { ObservabilityController } from './observability/observability.controller';
import { APP_CONFIG } from './tokens';
import { AllowAllProviderIdentity, PROVIDER_IDENTITY, ProviderAuthGuard } from './auth/provider-auth.guard';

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
  const app = await NestFactory.create(AppModule.forConfig(config), { logger: options.logger });
  app.enableShutdownHooks();
  return app;
}
