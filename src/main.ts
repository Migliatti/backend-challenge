import 'reflect-metadata';
import { createApp } from './app.factory';
import { loadConfig } from './config';

const config = loadConfig();
const app = await createApp(config);
await app.listen(config.port, '0.0.0.0');
