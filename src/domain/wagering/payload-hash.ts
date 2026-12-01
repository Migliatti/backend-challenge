import { createHash } from 'node:crypto';

/**
 * payloadHash algorithm (v1): `sha256:` + hex SHA-256 of the UTF-8 canonical
 * JSON of the business fields. Canonical JSON = JSON.stringify with object keys
 * sorted recursively (code-unit order), no whitespace, `undefined` fields omitted.
 * Money is normalized before hashing (amount via Money.toString, "25" -> "25.00").
 * The Idempotency-Key header and transport metadata are NOT hashed.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function payloadHash(businessFields: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(canonicalJson(businessFields), 'utf8').digest('hex')}`;
}
