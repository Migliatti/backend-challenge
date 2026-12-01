import 'reflect-metadata';
import { describe, expect, test } from 'bun:test';
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ProviderAuthGuard, AllowAllProviderIdentity, type ProviderIdentityPort } from './provider-auth.guard';
import { HealthController } from '../health/health.controller';
import { WageringController } from '../wagering/wagering.controller';

const ctx = (headers: Record<string, string> = {}) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as unknown as ExecutionContext;

describe('ProviderAuthGuard', () => {
  test('no-op identity lets every request through', async () => {
    expect(await new ProviderAuthGuard(new AllowAllProviderIdentity()).canActivate(ctx())).toBe(true);
  });

  test('a port that cannot identify the caller yields 401', async () => {
    const deny: ProviderIdentityPort = { authenticate: async () => null };
    await expect(new ProviderAuthGuard(deny).canActivate(ctx())).rejects.toBeInstanceOf(UnauthorizedException);
  });

  test('health stays open while wagering is guarded', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, HealthController)).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, WageringController)).toContain(ProviderAuthGuard);
  });
});
