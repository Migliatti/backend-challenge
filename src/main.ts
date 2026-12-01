import 'reflect-metadata';
import { createApp } from './app.factory';
import { ConfigError, loadConfig, type AppConfig } from './config';

let config: AppConfig;
try {
  config = loadConfig();
} catch (error) {
  // Fail fast: a misconfigured process never starts serving or consuming.
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
const app = await createApp(config);
// Only the api role binds the public port; worker roles serve health and metrics on OPS_PORT.
await app.listen(config.role === 'api' ? config.port : config.opsPort, '0.0.0.0');
