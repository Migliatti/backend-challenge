import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication, type LoggerService, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from './config';
import { ormConfig } from './database/mikro-orm.config';
import { HealthController } from './health/health.controller';
import { APP_CONFIG } from './tokens';

@Module({})
class AppModule {
  static forConfig(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [MikroOrmModule.forRoot(ormConfig(config.databaseUrl))],
      controllers: [HealthController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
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
