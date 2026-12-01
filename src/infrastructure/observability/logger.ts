/**
 * Structured JSON logs. Only an allow-list of correlation/diagnostic fields is
 * emitted, so financial payloads (amounts, balances, request bodies) can never
 * leak into logs by accident. Same line shape as the pino logger in ./nest-logger.ts.
 */
import { currentCorrelationId } from './correlation';

export interface LogFields {
  correlationId?: string;
  messageId?: string;
  transactionId?: string;
  walletId?: string;
  providerId?: string;
  status?: string;
  failureCode?: string;
  disposition?: string;
  attempt?: number;
  durationMs?: number;
  consistent?: boolean;
  checkedEntries?: number;
  error?: string;
}

const ALLOWED = new Set<string>([
  'correlationId', 'messageId', 'transactionId', 'walletId', 'providerId', 'status', 'failureCode',
  'disposition', 'attempt', 'durationMs', 'consistent', 'checkedEntries', 'error',
]);

export type LogLevel = 'info' | 'warn' | 'error';

export function formatLog(level: LogLevel, event: string, fields: LogFields = {}): string {
  // Lines written while a request or message runs carry its correlation id unless the caller set one.
  const withCorrelation = fields.correlationId === undefined
    ? { ...fields, correlationId: currentCorrelationId() }
    : fields;
  const out: Record<string, unknown> = { ts: new Date().toISOString(), level, event };
  for (const [k, v] of Object.entries(withCorrelation)) if (ALLOWED.has(k) && v !== undefined) out[k] = v;
  return JSON.stringify(out);
}

/** Disabled under `bun test` unless LOG_JSON=1, to keep test output readable. */
const enabled = process.env.LOG_JSON === '1' || process.env.NODE_ENV !== 'test';

export function log(level: LogLevel, event: string, fields?: LogFields): void {
  if (!enabled) return;
  (level === 'info' ? process.stdout : process.stderr).write(formatLog(level, event, fields) + '\n');
}
