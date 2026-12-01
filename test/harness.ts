import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { createApp } from '../src/app.factory';
import { loadConfig, type AppConfig } from '../src/config';

/**
 * Integration harness: talks to the real Postgres and LocalStack started by
 * `docker compose up -d postgres localstack`. Connection details come from the
 * same env vars as the app (see .env.example), so ports are configurable.
 */
export function testConfig(): AppConfig {
  return { ...loadConfig(), sqsReadyTimeoutMs: 1500 };
}

export interface RunningApp {
  url: string;
  close(): Promise<void>;
}

export async function startApp(config: AppConfig): Promise<RunningApp> {
  const app: INestApplication = await createApp(config, { logger: false });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  return { url: url.replace('[::1]', '127.0.0.1'), close: () => app.close() };
}
