import type { Money } from '../money/money';
import type { FailureCode } from '../wagering/failure-code';

export enum WagerTransactionKind {
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING',
  PendingReference = 'PENDING_REFERENCE',
  Processed = 'PROCESSED',
  Rejected = 'REJECTED',
  Failed = 'FAILED',
}

/** Provider id used for internally generated transactions (OPENING). */
export const INTERNAL_PROVIDER_ID = 'internal';

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
}

export type CreateWagerTransactionProps = Omit<
  WagerTransactionState,
  'status' | 'referenceTransactionId' | 'failureCode' | 'processedAt'
>;

/**
 * First slice: only creation/rehydration and the internal OPENING factory.
 * Transitions and kind-specific validation arrive with the BET/WIN tickets.
 */
export class WagerTransaction {
  private constructor(
    readonly id: string,
    readonly providerId: string,
    readonly externalTransactionId: string,
    readonly idempotencyKey: string,
    readonly payloadHash: string,
    readonly walletId: string,
    readonly playerId: string,
    readonly roundId: string,
    readonly gameId: string,
    readonly kind: WagerTransactionKind,
    readonly money: Money,
    readonly referenceExternalTransactionId: string | undefined,
    readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId?: string,
    private _failureCode?: FailureCode,
    private _processedAt?: Date,
  ) {}

  /** External transactions; OPENING is internal and cannot be created here. */
  static create(p: CreateWagerTransactionProps): WagerTransaction {
    if (p.kind === WagerTransactionKind.Opening) throw new Error('OPENING is internal and cannot be submitted');
    return WagerTransaction.rehydrate({ ...p, status: WagerTransactionStatus.Pending });
  }

  /** Internal opening credit, born already PROCESSED. */
  static opening(p: { id: string; walletId: string; playerId: string; money: Money; at: Date }): WagerTransaction {
    const ext = `opening:${p.walletId}`;
    return WagerTransaction.rehydrate({
      id: p.id,
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: ext,
      idempotencyKey: ext,
      payloadHash: ext,
      walletId: p.walletId,
      playerId: p.playerId,
      roundId: ext,
      gameId: INTERNAL_PROVIDER_ID,
      kind: WagerTransactionKind.Opening,
      money: p.money,
      createdAt: p.at,
      status: WagerTransactionStatus.Processed,
      processedAt: p.at,
    });
  }

  static rehydrate(s: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      s.id, s.providerId, s.externalTransactionId, s.idempotencyKey, s.payloadHash, s.walletId, s.playerId,
      s.roundId, s.gameId, s.kind, s.money, s.referenceExternalTransactionId, s.createdAt, s.status,
      s.referenceTransactionId, s.failureCode, s.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  /**
   * Valid transitions: PENDING|PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED,
   * PENDING -> PENDING_REFERENCE. Terminal states never change.
   */
  markProcessed(referenceTransactionId: string | undefined, at: Date): void {
    this.assertNotTerminal('PROCESSED');
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._processedAt = at;
  }

  markPendingReference(): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(this._status, WagerTransactionStatus.PendingReference);
    }
    this._status = WagerTransactionStatus.PendingReference;
  }

  reject(code: FailureCode, at: Date = new Date()): void {
    this.assertNotTerminal('REJECTED');
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._processedAt = at;
  }

  fail(code: FailureCode, at: Date = new Date()): void {
    this.assertNotTerminal('FAILED');
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
  }

  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  /** LOSS only records the outcome; every other kind moves the wallet balance. */
  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  /** REFUND and ROLLBACK must point at the transaction they reverse. */
  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  private assertNotTerminal(target: string): void {
    if (this.isTerminal()) throw new InvalidTransactionStateError(this._status, target);
  }
}

/** Statuses a transaction never leaves. */
export const TERMINAL_STATUSES: readonly WagerTransactionStatus[] = [
  WagerTransactionStatus.Processed, WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed,
];

const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_STATUSES);

export class InvalidTransactionStateError extends Error {
  constructor(from: string, to: string) {
    super(`Invalid transition ${from} -> ${to}`);
    this.name = 'InvalidTransactionStateError';
  }
}
