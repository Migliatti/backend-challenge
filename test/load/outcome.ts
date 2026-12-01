/**
 * How the load client sees one response. "business" (422) and "conflict" (409) are expected
 * outcomes of the mixed scenario, so they are reported apart from system failures.
 * "unexpected" means the generator sent something the API should have accepted (400, 404).
 */
export type Outcome = 'ok' | 'business' | 'conflict' | 'transient' | 'server' | 'network' | 'unexpected';

export const OUTCOMES: readonly Outcome[] = [
  'ok', 'business', 'conflict', 'transient', 'server', 'network', 'unexpected',
];

/** `status` is null when no HTTP response arrived (connection refused, reset, timeout). */
export function classify(status: number | null): Outcome {
  if (status === null) return 'network';
  if (status >= 200 && status < 300) return 'ok';
  if (status === 422) return 'business';
  if (status === 409) return 'conflict';
  if (status === 503) return 'transient';
  if (status >= 500) return 'server';
  return 'unexpected';
}
