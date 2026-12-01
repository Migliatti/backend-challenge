import { afterAll, beforeAll, expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../src/database/mikro-orm.config';
import { testConfig } from './harness';

let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
});
afterAll(async () => {
  await orm?.getMigrator().up();
  await orm?.close(true);
});

test('migrations apply and fully revert against real Postgres', async () => {
  const migrator = orm.getMigrator();
  await migrator.up();
  expect(await migrator.getPendingMigrations()).toHaveLength(0);
  expect((await migrator.getExecutedMigrations()).length).toBeGreaterThan(0);

  await migrator.down({ to: 0 });
  expect(await migrator.getExecutedMigrations()).toHaveLength(0);
  expect((await migrator.getPendingMigrations()).length).toBeGreaterThan(0);
});
