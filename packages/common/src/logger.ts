import { pino, type Logger } from 'pino';
import { env } from './config';

export type { Logger };

/**
 * Structured JSON logs (one line per event). In production these go to stdout and
 * a log shipper (Fluent Bit, Vector, CloudWatch agent...) sends them to the log store.
 * When tracing is on, the OpenTelemetry pino instrumentation adds trace_id/span_id.
 */
export function createLogger(service: string): Logger {
  return pino({
    level: env('LOG_LEVEL', 'info'),
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: ['req.headers.authorization', 'headers.authorization'],
  });
}
