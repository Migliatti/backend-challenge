import { describe, expect, test } from 'bun:test';
import {
  FailureCode, OUTCOME_BY_FAILURE_CODE, OutcomeClass, WageringError, discloseBalanceFor, httpStatusForFailure,
} from './failure-code';

describe('WALLET_NOT_FOUND has one meaning per HTTP surface', () => {
  test('as a persisted transaction outcome (POST) it is a business rejection: 422, same as the stored REJECTED row', () => {
    expect(OUTCOME_BY_FAILURE_CODE[FailureCode.WalletNotFound]).toBe(OutcomeClass.BusinessRejection);
    expect(httpStatusForFailure(FailureCode.WalletNotFound)).toBe(422);
  });

  test('a GET lookup that finds no wallet raises 404 by naming the NOT_FOUND outcome explicitly', () => {
    expect(new WageringError(FailureCode.WalletNotFound, 'Wallet not found', OutcomeClass.NotFound).httpStatus).toBe(404);
    expect(new WageringError(FailureCode.WalletNotFound, 'Wallet not found').httpStatus).toBe(422);
  });

  test('hides the balance; every other outcome, and a missing code, discloses it', () => {
    expect(discloseBalanceFor(FailureCode.WalletNotFound)).toBe(false);
    expect(discloseBalanceFor(FailureCode.InsufficientFunds)).toBe(true);
    expect(discloseBalanceFor(null)).toBe(true);
    expect(discloseBalanceFor(undefined)).toBe(true);
  });
});

describe('failure taxonomy', () => {
  test('every failure code has exactly one outcome class', () => {
    for (const code of Object.values(FailureCode)) expect(OUTCOME_BY_FAILURE_CODE[code]).toBeDefined();
  });

  test('reference kind code is named ReferenceKindInvalid and keeps its wire value', () => {
    expect(String(FailureCode.ReferenceKindInvalid)).toBe('REFERENCE_KIND_INVALID');
  });
});
