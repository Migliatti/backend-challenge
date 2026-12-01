import { describe, expect, test } from 'bun:test';
import { formatCents, rngFrom, seedTag, shuffle, uuidFrom } from './random';

describe('deterministic identifiers and values', () => {
  test('uuidFrom is stable for the same seed and label and differs otherwise', () => {
    expect(uuidFrom('s1', 'player:0')).toBe(uuidFrom('s1', 'player:0'));
    expect(uuidFrom('s1', 'player:0')).not.toBe(uuidFrom('s1', 'player:1'));
    expect(uuidFrom('s1', 'player:0')).not.toBe(uuidFrom('s2', 'player:0'));
  });

  test('uuidFrom produces a UUID v4 layout accepted by the API validators', () => {
    const id = uuidFrom('s1', 'x');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('seedTag is 8 hex chars and depends on the seed', () => {
    expect(seedTag('abc')).toMatch(/^[0-9a-f]{8}$/);
    expect(seedTag('abc')).toBe(seedTag('abc'));
    expect(seedTag('abc')).not.toBe(seedTag('abd'));
  });

  test('rngFrom yields the same sequence for the same seed and label, in [0, 1)', () => {
    const a = rngFrom('seed', 'mixed');
    const b = rngFrom('seed', 'mixed');
    const seqA = Array.from({ length: 1000 }, () => a());
    const seqB = Array.from({ length: 1000 }, () => b());
    expect(seqA).toEqual(seqB);
    expect(seqA.every((v) => v >= 0 && v < 1)).toBe(true);
    const other = rngFrom('seed', 'hot');
    expect(Array.from({ length: 20 }, () => other())).not.toEqual(seqA.slice(0, 20));
  });

  test('shuffle is a seeded permutation (same elements, same order for the same seed)', () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const once = shuffle(rngFrom('k', 'a'), items);
    expect(once.slice().sort((x, y) => x - y)).toEqual(items);
    expect(shuffle(rngFrom('k', 'a'), items)).toEqual(once);
    expect(items).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); // input untouched
  });

  test('formatCents renders scale-2 decimal money strings', () => {
    expect(formatCents(0)).toBe('0.00');
    expect(formatCents(5)).toBe('0.05');
    expect(formatCents(1234)).toBe('12.34');
    expect(formatCents(100000)).toBe('1000.00');
  });

  test('formatCents keeps the sign of negative amounts', () => {
    expect(formatCents(-1234)).toBe('-12.34');
    expect(formatCents(-5)).toBe('-0.05');
    expect(formatCents(-100000)).toBe('-1000.00');
  });
});
