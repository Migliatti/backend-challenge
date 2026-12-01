import 'reflect-metadata';
import { describe, expect, test } from 'bun:test';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ObservabilityController } from './observability.controller';
import { MetricsController } from './metrics.controller';
import { ProviderAuthGuard } from '../auth/provider-auth.guard';

describe('observability guards', () => {
  test('/metrics is not behind provider auth; reconciliation is', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, MetricsController) ?? []).toEqual([]);
    expect(Reflect.getMetadata(GUARDS_METADATA, MetricsController.prototype.scrape) ?? []).toEqual([]);
    expect(Reflect.getMetadata(GUARDS_METADATA, ObservabilityController.prototype.reconcile)).toEqual([ProviderAuthGuard]);
  });
});
