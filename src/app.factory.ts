import 'reflect-metadata';
import {
  Module, type DynamicModule, type INestApplication, type LoggerService, type LogLevel, type Provider, type Type,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig, Role } from './config';
import { correlationIdFrom, runWithCorrelationId } from './infrastructure/observability/correlation';
import { createJsonLogger, PinoLoggerService } from './infrastructure/observability/nest-logger';
import { setProcessLogger } from './infrastructure/observability/logger';
import { ormConfig } from './infrastructure/database/mikro-orm.config';
import { HealthController } from './interface/health/health.controller';
import { WalletsController } from './interface/wallets/wallets.controller';
import { WalletRepository } from './infrastructure/wallets/wallet.repository';
import { WageringController } from './interface/wagering/wagering.controller';
import { WageringRepository } from './infrastructure/wagering/wagering.repository';
import { OutboxWorker } from './interface/outbox/outbox.worker';
import { WagerConsumerWorker } from './interface/wagering/wagering.consumer.worker';
import { PendingReferenceWorker } from './interface/wagering/pending-reference.worker';
import { PendingReferenceReprocessor } from './application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from './infrastructure/wagering/pending-reference.repository';
import { QueriesController } from './interface/queries/queries.controller';
import { QueriesRepository } from './infrastructure/queries/queries.repository';
import { ObservabilityController } from './interface/observability/observability.controller';
import { MetricsController } from './interface/observability/metrics.controller';
import { APP_CONFIG } from './tokens';
import { AllowAllProviderIdentity, PROVIDER_IDENTITY, ProviderAuthGuard } from './interface/auth/provider-auth.guard';

interface RoleModule {
  controllers: Type<unknown>[];
  providers: Provider[];
}

/**
 * The Postgres store of the PENDING_REFERENCE worker (with the wallet lock timeout). One instance per
 * process: the pending-worker role shares it between its sweeps and its gauge sampling.
 */
export function createPendingReferenceRepository(orm: MikroORM, config: AppConfig): PendingReferenceRepository {
  return new PendingReferenceRepository(orm, config.wagerLockTimeoutMs);
}

/**
 * Composition of the PENDING_REFERENCE reprocessor over a given store, with the settings from config.
 * Used by the pending-worker role and by the integration tests that drive a sweep.
 */
export function createPendingReferenceReprocessor(
  reference: PendingReferenceRepository, config: AppConfig,
): PendingReferenceReprocessor {
  return new PendingReferenceReprocessor(reference, {
    policy: config.pendingReferencePolicy,
    batchSize: config.pendingReferenceBatchSize,
    leaseMs: config.pendingReferenceLeaseMs,
  });
}

/**
 * The module each role mounts (ADR 0003). Every role gets health and metrics; only
 * `api` serves business routes, and each worker role mounts exactly one worker.
 */
const ROLE_MODULES: Record<Role, RoleModule> = {
  api: {
    controllers: [WalletsController, WageringController, QueriesController, ObservabilityController],
    providers: [WalletRepository, WageringRepository, QueriesRepository],
  },
  consumer: { controllers: [], providers: [WageringRepository, WagerConsumerWorker] },
  outbox: { controllers: [], providers: [OutboxWorker] },
  'pending-worker': {
    controllers: [],
    providers: [
      { provide: PendingReferenceRepository, useFactory: createPendingReferenceRepository, inject: [MikroORM, APP_CONFIG] },
      {
        provide: PendingReferenceReprocessor,
        useFactory: createPendingReferenceReprocessor,
        inject: [PendingReferenceRepository, APP_CONFIG],
      },
      PendingReferenceWorker,
    ],
  },
};

@Module({})
class AppModule {
  static forConfig(config: AppConfig): DynamicModule {
    const role = ROLE_MODULES[config.role];
    return {
      module: AppModule,
      imports: [MikroOrmModule.forRoot(ormConfig(config.databaseUrl))],
      controllers: [HealthController, MetricsController, ...role.controllers],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: PROVIDER_IDENTITY, useClass: AllowAllProviderIdentity },
        ProviderAuthGuard,
        ...role.providers,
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
  const processLogger = createJsonLogger({ role: config.role, instanceId: config.instanceId, level: config.logLevel });
  setProcessLogger(processLogger);
  const logger = options.logger === undefined ? new PinoLoggerService(processLogger) : options.logger;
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
