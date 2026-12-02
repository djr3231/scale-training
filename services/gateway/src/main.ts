import fastifyJwt from '@fastify/jwt';
import httpProxy from '@fastify/http-proxy';
import type { FastifyRequest } from 'fastify';
import {
  createHttpServer,
  createLogger,
  createRedis,
  env,
  envBool,
  envInt,
  forbidden,
  registerShutdown,
  tooManyRequests,
  unauthorized,
} from '@scale/common';
import { RateLimiter } from './rate-limiter';

const SERVICE = 'gateway';

interface JwtUser {
  sub: string;
  role: 'user' | 'admin';
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtUser;
    user: JwtUser;
  }
}

/**
 * API Gateway / edge service. Single entry point that:
 *  - authenticates the caller (JWT) and forwards a trusted identity (x-user-id / x-user-role)
 *  - rate limits per user (or per IP for anonymous calls)
 *  - routes to internal services (L7 reverse proxy with keep-alive connection pools)
 * Internal services are NOT reachable from outside; only this one is exposed.
 */
async function main() {
  const log = createLogger(SERVICE);
  const redis = createRedis(env('REDIS_URL', 'redis://localhost:6379'), log);
  const limiter = new RateLimiter(redis, envInt('RATE_LIMIT_PER_SEC', 50), envInt('RATE_LIMIT_BURST', 100));
  const upstreamTimeoutMs = envInt('UPSTREAM_TIMEOUT_MS', 5000);

  const server = await createHttpServer({
    service: SERVICE,
    logger: log,
    readiness: [{ name: 'redis', check: () => redis.ping() }],
  });
  const { app } = server;

  await app.register(fastifyJwt, { secret: env('JWT_SECRET', 'dev-secret-change-me') });

  // DEV ONLY login: issues a token for any user id. Replace with a real identity provider
  // (Cognito, Auth0, Keycloak...) in production and set AUTH_DEV_LOGIN=false.
  if (envBool('AUTH_DEV_LOGIN', true)) {
    app.post<{ Body: { userId: string; role?: 'user' | 'admin' } }>(
      '/auth/token',
      {
        schema: {
          body: {
            type: 'object',
            required: ['userId'],
            additionalProperties: false,
            properties: {
              userId: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_.@-]+$' },
              role: { type: 'string', enum: ['user', 'admin'] },
            },
          },
        },
      },
      async (req) => {
        const token = app.jwt.sign({ sub: req.body.userId, role: req.body.role ?? 'user' }, { expiresIn: '12h' });
        return { token, tokenType: 'Bearer', expiresInSec: 12 * 3600 };
      },
    );
  }

  const authenticate = async (req: FastifyRequest, required: boolean): Promise<JwtUser | undefined> => {
    if (!req.headers.authorization) {
      if (required) throw unauthorized();
      return undefined;
    }
    try {
      return await req.jwtVerify<JwtUser>();
    } catch {
      throw unauthorized('Invalid or expired token');
    }
  };

  // Everything under /api goes through auth + rate limiting, then to a backend.
  await app.register(async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      const isCatalogRead = req.url.startsWith('/api/events') && req.method === 'GET';
      const user = await authenticate(req, !isCatalogRead);
      if (req.url.startsWith('/api/events') && req.method !== 'GET' && user?.role !== 'admin') {
        throw forbidden('Admin role required');
      }

      const rl = await limiter.consume(user ? `user:${user.sub}` : `ip:${req.ip}`);
      reply.header('ratelimit-limit', rl.limit);
      reply.header('ratelimit-remaining', Math.max(0, rl.remaining));
      if (!rl.allowed) {
        reply.header('retry-after', Math.ceil(rl.retryAfterMs / 1000));
        throw tooManyRequests();
      }

      // NEVER trust identity headers from the client: overwrite them.
      delete req.headers['x-user-id'];
      delete req.headers['x-user-role'];
      if (user) {
        req.headers['x-user-id'] = user.sub;
        req.headers['x-user-role'] = user.role;
      }
    });

    const routes = [
      { upstream: env('CATALOG_URL', 'http://localhost:3001'), prefix: '/api/events', rewritePrefix: '/events' },
      { upstream: env('ORDERS_URL', 'http://localhost:3002'), prefix: '/api/orders', rewritePrefix: '/orders' },
    ];
    for (const route of routes) {
      await api.register(httpProxy, {
        ...route,
        // Keep-alive connection pool per upstream: opening a TCP connection per request is
        // expensive and exhausts ephemeral ports under load.
        undici: {
          connections: envInt('UPSTREAM_CONNECTIONS', 128),
          pipelining: 1,
          keepAliveTimeout: 30_000,
          headersTimeout: upstreamTimeoutMs,
          bodyTimeout: upstreamTimeoutMs,
        },
        replyOptions: {
          rewriteRequestHeaders: (req, headers) => ({ ...headers, 'x-request-id': req.id }),
        },
      });
    }
  });

  registerShutdown(
    log,
    { drainDelayMs: envInt('SHUTDOWN_DRAIN_DELAY_MS', 5000), timeoutMs: 25_000, markNotReady: server.markNotReady },
    [
      { name: 'http', run: () => app.close() },
      { name: 'redis', run: () => redis.quit() },
    ],
  );

  await server.listen();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
