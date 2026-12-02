import type { Logger } from './logger';
import { sleep } from './time';

export interface ShutdownStep {
  name: string;
  run: () => Promise<unknown> | unknown;
}

/**
 * Graceful shutdown. Kubernetes sends SIGTERM, waits terminationGracePeriodSeconds, then SIGKILL.
 * Order matters:
 *   1. mark NOT ready  -> readiness probe fails, the pod is removed from Service endpoints
 *   2. wait a bit      -> load balancers / kube-proxy need time to notice (drainDelayMs)
 *   3. stop accepting new work (HTTP server, Kafka consumers) and finish in-flight work
 *   4. flush and close connections (producer, DB pools, Redis)
 */
export function registerShutdown(log: Logger, opts: { drainDelayMs: number; timeoutMs: number; markNotReady: () => void }, steps: ShutdownStep[]) {
  let shuttingDown = false;
  const handler = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutdown: started');
    const force = setTimeout(() => {
      log.error('shutdown: timed out, forcing exit');
      process.exit(1);
    }, opts.timeoutMs);
    force.unref();

    opts.markNotReady();
    await sleep(opts.drainDelayMs);
    for (const step of steps) {
      try {
        await step.run();
        log.info({ step: step.name }, 'shutdown: step done');
      } catch (err) {
        log.error({ err, step: step.name }, 'shutdown: step failed');
      }
    }
    const otel = (globalThis as { __otelSdk?: { shutdown: () => Promise<void> } }).__otelSdk;
    if (otel) await otel.shutdown().catch(() => undefined);
    log.info('shutdown: complete');
    process.exit(0);
  };
  process.on('SIGTERM', () => void handler('SIGTERM'));
  process.on('SIGINT', () => void handler('SIGINT'));
}
