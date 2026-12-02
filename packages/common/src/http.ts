import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance, type FastifyError, type FastifyBaseLogger } from 'fastify';
import underPressure from '@fastify/under-pressure';
import { AppError } from './errors';
import { envInt } from './config';
import type { Logger } from './logger';
import { httpRequestDuration, initMetrics, registry } from './metrics';

export interface ReadinessCheck {
  name: string;
  check: () => Promise<unknown>;
}

export interface HttpServerOptions {
  service: string;
  logger: Logger;
  readiness?: ReadinessCheck[];
}

export interface HttpServer {
  app: FastifyInstance;
  markNotReady: () => void;
  listen: () => Promise<void>;
}

const QUIET_ROUTES = /^\/(health|metrics)/;

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds a Fastify server with the things every service needs:
 * request ids, metrics, health probes, error mapping and load shedding.
 */
export async function createHttpServer(opts: HttpServerOptions): Promise<HttpServer> {
  initMetrics(opts.service);
  const app = Fastify({
    loggerInstance: opts.logger as unknown as FastifyBaseLogger,
    // Re-use the caller's request id so one id follows the request through all services.
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
    // We log requests ourselves (see onResponse) - Fastify's default logs 2 lines per request.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: true,
    bodyLimit: 256 * 1024,
    // Keep-alive must be LONGER than the load balancer idle timeout (AWS ALB: 60s),
    // otherwise the server may close a socket the LB is about to reuse -> random 502s.
    keepAliveTimeout: envInt('HTTP_KEEP_ALIVE_TIMEOUT_MS', 65_000),
    requestTimeout: envInt('HTTP_REQUEST_TIMEOUT_MS', 30_000),
  });

  let ready = true;
  const latency = httpRequestDuration();

  // Load shedding: when the event loop is overloaded, answer 503 fast instead of
  // queueing more work and making every request slow (protects p99 latency).
  await app.register(underPressure, {
    maxEventLoopDelay: envInt('MAX_EVENT_LOOP_DELAY_MS', 1000),
    maxEventLoopUtilization: 0.98,
    retryAfter: 1,
    exposeStatusRoute: false,
    pressureHandler: (_req, reply, type, value) => {
      reply.code(503).header('retry-after', '1').send({
        error: { code: 'overloaded', message: `Server overloaded (${type}=${value})` },
      });
    },
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (QUIET_ROUTES.test(route)) return;
    latency.observe({ method: req.method, route, status_code: String(reply.statusCode) }, reply.elapsedTime / 1000);
    req.log.info(
      { method: req.method, url: req.url, route, statusCode: reply.statusCode, durationMs: Math.round(reply.elapsedTime) },
      'request completed',
    );
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.code(400).send({ error: { code: 'validation_failed', message: fe.message } });
    }
    if (fe.statusCode && fe.statusCode < 500) {
      return reply.code(fe.statusCode).send({ error: { code: fe.code ?? 'bad_request', message: fe.message } });
    }
    // Errors from a proxied upstream (gateway): keep 502/503/504 so clients and LBs know to retry.
    if (fe.statusCode === 502 || fe.statusCode === 503 || fe.statusCode === 504) {
      req.log.warn({ err: fe.message, statusCode: fe.statusCode }, 'upstream error');
      return reply.code(fe.statusCode).send({ error: { code: 'upstream_unavailable', message: 'Upstream service unavailable' } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: 'not_found', message: `Route ${req.method} ${req.url} not found` } });
  });

  // Liveness: "is the process alive?" Never check dependencies here, or a DB blip
  // makes Kubernetes restart every pod at once.
  app.get('/health/live', async () => ({ status: 'ok' }));

  // Readiness: "should I get traffic?" Checks dependencies. Failing -> removed from the LB, not restarted.
  app.get('/health/ready', async (_req, reply) => {
    if (!ready) return reply.code(503).send({ status: 'shutting_down' });
    const results: Record<string, string> = {};
    let ok = true;
    await Promise.all(
      (opts.readiness ?? []).map(async (c) => {
        try {
          await withTimeout(c.check(), 2000);
          results[c.name] = 'ok';
        } catch (err) {
          ok = false;
          results[c.name] = (err as Error).message;
        }
      }),
    );
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', checks: results });
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });

  return {
    app,
    markNotReady: () => {
      ready = false;
    },
    listen: async () => {
      await app.listen({ host: '0.0.0.0', port: envInt('PORT', 3000) });
    },
  };
}
