import client from 'prom-client';

/**
 * One Prometheus registry per process. Every service exposes it on GET /metrics.
 * Naming follows Prometheus conventions: <namespace>_<what>_<unit>, counters end with _total.
 */
export const registry = new client.Registry();
let initialized = false;

export function initMetrics(service: string): void {
  if (initialized) return;
  initialized = true;
  registry.setDefaultLabels({ service });
  client.collectDefaultMetrics({ register: registry });
}

const cache = new Map<string, unknown>();

function memo<T>(name: string, make: () => T): T {
  if (!cache.has(name)) cache.set(name, make());
  return cache.get(name) as T;
}

export function counter(name: string, help: string, labelNames: string[] = []): client.Counter<string> {
  return memo(name, () => new client.Counter({ name, help, labelNames, registers: [registry] }));
}

export function gauge(
  name: string,
  help: string,
  labelNames: string[] = [],
  collect?: (this: client.Gauge<string>) => void | Promise<void>,
): client.Gauge<string> {
  return memo(name, () => new client.Gauge({ name, help, labelNames, registers: [registry], ...(collect ? { collect } : {}) }));
}

export function histogram(
  name: string,
  help: string,
  labelNames: string[] = [],
  buckets: number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
): client.Histogram<string> {
  return memo(name, () => new client.Histogram({ name, help, labelNames, buckets, registers: [registry] }));
}

export const httpRequestDuration = () =>
  histogram('http_server_request_duration_seconds', 'HTTP server request latency', ['method', 'route', 'status_code']);
