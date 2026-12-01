import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { testConfig, withDatabase } from '../harness';

// Runs against a throwaway database so down/up never touches the schema the
// other integration files use.
const dbName = `migrations_test_${randomUUID().replace(/-/g, '')}`;
let admin: MikroORM;
let orm: MikroORM;

beforeAll(async () => {
  admin = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await admin.em.getConnection().execute(`create database "${dbName}"`);
  orm = await MikroORM.init({ ...ormConfig(withDatabase(testConfig().databaseUrl, dbName)), connect: true });
});
afterAll(async () => {
  await orm?.close(true);
  await admin?.em.getConnection().execute(`drop database if exists "${dbName}" with (force)`);
  await admin?.close(true);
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
