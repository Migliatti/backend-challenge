import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from './mikro-orm.config';

const [command, arg] = process.argv.slice(2);
const orm = await MikroORM.init({ ...ormConfig(), connect: true });
const migrator = orm.getMigrator();

try {
  switch (command) {
    case 'up':
      console.log(await migrator.up());
      break;
    case 'down':
      // Reverts one migration by default; `down all` reverts everything.
      console.log(await migrator.down(arg === 'all' ? { to: 0 } : undefined));
      break;
    case 'create':
      console.log(await migrator.createMigration(undefined, true, false, arg));
      break;
    default:
      throw new Error(`unknown command: ${command} (expected up | down [all] | create [name])`);
  }
} finally {
  await orm.close(true);
}
