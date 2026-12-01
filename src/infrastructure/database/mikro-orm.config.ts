import { defineConfig } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../config';

export function ormConfig(databaseUrl = loadConfig().databaseUrl) {
  return defineConfig({
    clientUrl: databaseUrl,
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    // Fail fast at boot; readiness reports DB availability instead of crashing.
    connect: false,
    pool: { min: 0, max: 10, acquireTimeoutMillis: 2000 },
    driverOptions: { connection: { connectionTimeoutMillis: 2000 } },
    migrations: {
      path: fileURLToPath(new URL('./migrations', import.meta.url)),
      glob: '!(*.d).{js,ts}',
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
  });
}

export default ormConfig();
