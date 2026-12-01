import { expect, test } from 'bun:test';
import { ensureInfra } from '../infra';

test('unreachable infra fails with a clear hint instead of raw ECONNREFUSED', async () => {
  const err = await ensureInfra({
    databaseUrl: 'postgres://app:app@127.0.0.1:1/x',
    sqsEndpoint: 'http://127.0.0.1:2',
  }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain('bun run test:int');
  expect((err as Error).message).toContain('127.0.0.1:1');
});
