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

/** Structural fingerprint of the public schema: tables, columns, constraints, indexes and triggers. */
async function schemaSnapshot(): Promise<string> {
  const conn = orm.em.getConnection();
  const rows = await conn.execute<{ kind: string; detail: string }[]>(`
    select 'column' as kind, table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable as detail
      from information_schema.columns where table_schema = 'public' and table_name <> 'mikro_orm_migrations'
    union all
    select 'constraint', conrelid::regclass::text || ' ' || conname
      from pg_constraint where connamespace = 'public'::regnamespace
    union all
    select 'index', indexname || ' ' || indexdef
      from pg_indexes where schemaname = 'public' and tablename <> 'mikro_orm_migrations'
    union all
    select 'trigger', event_object_table || '.' || trigger_name
      from information_schema.triggers where trigger_schema = 'public'
    order by 1, 2`);
  return rows.map((r) => `${r.kind} ${r.detail}`).join('\n');
}

test('up → down → up against real Postgres succeeds and leaves the expected schema', async () => {
  const migrator = orm.getMigrator();
  await migrator.up();
  const afterFirstUp = await schemaSnapshot();

  const tables = (
    await orm.em.getConnection().execute<{ table_name: string }[]>(
      `select table_name from information_schema.tables
         where table_schema = 'public' and table_name <> 'mikro_orm_migrations' order by table_name`,
    )
  ).map((r) => r.table_name);
  expect(tables).toEqual(['inbox_messages', 'outbox_messages', 'wager_transactions', 'wallet_ledger_entries', 'wallets']);

  await migrator.down();
  expect(await migrator.getPendingMigrations()).toHaveLength(1);

  await migrator.up();
  expect(await migrator.getPendingMigrations()).toHaveLength(0);
  expect(await schemaSnapshot()).toBe(afterFirstUp);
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
