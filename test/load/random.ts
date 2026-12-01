import { createHash } from 'node:crypto';

/**
 * Everything the load generator invents (ids, amounts, choices) derives from a seed,
 * so two runs with the same seed send the same requests in the same order. Timing
 * is not deterministic: it depends on the machine.
 */
function digest(...parts: string[]): Buffer {
  return createHash('sha256').update(parts.join('\u0000')).digest();
}

/** 8 hex chars identifying a seed; prefixes external ids so distinct seeds never share ids. */
export function seedTag(seed: string): string {
  return digest('tag', seed).toString('hex').slice(0, 8);
}

/** Deterministic UUID (v4 layout, accepted by the API's UUID validators) for `label` under `seed`. */
export function uuidFrom(seed: string, label: string): string {
  const hex = digest('uuid', seed, label).toString('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = '89ab'[parseInt(hex[16]!, 16) % 4]!;
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** Seeded PRNG (mulberry32) returning floats in [0, 1). Same (seed, label) gives the same sequence. */
export function rngFrom(seed: string, label: string): () => number {
  let a = digest('rng', seed, label).readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [min, max], both inclusive. */
export const intBetween = (rng: () => number, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1));

export const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

/** Seeded Fisher-Yates over a copy; the input is not modified. */
export function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Integer cents as a scale-2 decimal money string: 1234 -> "12.34", -5 -> "-0.05". */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
