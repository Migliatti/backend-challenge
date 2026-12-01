import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Context of the unit of work (HTTP request, SQS message...) being handled. Every log line
 * written while it runs carries these fields, without threading them through call sites.
 */
export interface LogContext {
  correlationId: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
}

const store = new AsyncLocalStorage<LogContext>();

export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return store.run({ correlationId }, fn);
}

/**
 * Runs `fn` as a new unit of work (a queue message, an outbox row, a reference attempt) with its
 * own ids. Ids set inside do not leak into the caller's context.
 */
export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  return store.run({ ...context }, fn);
}

/**
 * Runs `work` as a unit of work of its own, under a fresh correlation id, and hands its failure to
 * `onFailure`. Resolves once the failure is handled, so a caller can await a back-off.
 */
export async function runUnitOfWork(work: () => Promise<unknown>, onFailure: (error: unknown) => unknown): Promise<void> {
  await runWithLogContext({ correlationId: randomUUID() }, work).catch(onFailure);
}

export function currentCorrelationId(): string | undefined {
  return store.getStore()?.correlationId;
}

/** The running unit of work's log context, or undefined outside one. */
export function currentLogContext(): Readonly<LogContext> | undefined {
  return store.getStore();
}

/**
 * Adds known ids to the running unit of work: every later line in it carries them. Set once
 * where the id becomes known (e.g. after parsing a transaction), never per log call.
 * A no-op outside a unit of work, so callers on paths without one need no guard.
 */
export function setLogContext(ids: Partial<Omit<LogContext, 'correlationId'>>): void {
  const ctx = store.getStore();
  if (!ctx) return;
  if (ids.messageId !== undefined) ctx.messageId = ids.messageId;
  if (ids.transactionId !== undefined) ctx.transactionId = ids.transactionId;
  if (ids.walletId !== undefined) ctx.walletId = ids.walletId;
  if (ids.providerId !== undefined) ctx.providerId = ids.providerId;
}

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Reuses a caller-supplied id when it is safe to log; otherwise mints a new one. */
export function correlationIdFrom(headerValue: string | string[] | undefined): string {
  const candidate = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return candidate && SAFE_ID.test(candidate) ? candidate : randomUUID();
}
