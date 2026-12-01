import { describe, expect, test } from 'bun:test';
import { summarize } from './stats';
import { classify, OUTCOMES } from './outcome';

describe('summarize (nearest-rank percentiles)', () => {
  test('returns null for no samples', () => {
    expect(summarize([])).toBeNull();
  });

  test('percentiles use the nearest-rank method on sorted samples', () => {
    const s = summarize(Array.from({ length: 100 }, (_, i) => i + 1)); // 1..100
    expect(s).toMatchObject({ count: 100, p50: 50, p95: 95, p99: 99, max: 100, mean: 50.5 });
  });

  test('a single sample is every percentile', () => {
    expect(summarize([7])).toMatchObject({ count: 1, p50: 7, p95: 7, p99: 7, max: 7, mean: 7 });
  });

  test('does not depend on input order', () => {
    expect(summarize([3, 1, 2])).toEqual(summarize([1, 2, 3]));
  });
});

describe('classify (outcome class per HTTP status)', () => {
  test('maps the README status taxonomy to load outcome classes', () => {
    expect(classify(200)).toBe('ok');
    expect(classify(202)).toBe('ok');
    expect(classify(422)).toBe('business');
    expect(classify(409)).toBe('conflict');
    expect(classify(503)).toBe('transient');
    expect(classify(500)).toBe('server');
    expect(classify(null)).toBe('network');
  });

  test('anything else is unexpected for a generator that only sends valid requests', () => {
    expect(classify(400)).toBe('unexpected');
    expect(classify(404)).toBe('unexpected');
    expect(classify(302)).toBe('unexpected');
  });

  test('every class is listed once', () => {
    expect(new Set(OUTCOMES).size).toBe(OUTCOMES.length);
  });
});
