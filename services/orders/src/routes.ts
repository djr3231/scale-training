import type { FastifyInstance, FastifyRequest } from 'fastify';
import { badRequest, isUuid, notFound, unauthorized } from '@scale/common';
import { toDto, type OrderService } from './orders';

const userIdOf = (req: FastifyRequest): string => {
  // Set by the gateway after JWT validation. Internal network only.
  const id = req.headers['x-user-id'];
  if (typeof id !== 'string' || id === '') throw unauthorized();
  return id;
};

export function registerRoutes(app: FastifyInstance, orders: OrderService) {
  app.post<{ Body: { eventId: string; quantity: number } }>(
    '/orders',
    {
      schema: {
        body: {
          type: 'object',
          required: ['eventId', 'quantity'],
          additionalProperties: false,
          properties: {
            eventId: { type: 'string', format: 'uuid' },
            quantity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (req, reply) => {
      const userId = userIdOf(req);
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || key.length < 1 || key.length > 100) {
        throw badRequest('Idempotency-Key header is required (1-100 chars)');
      }
      const { order, replay } = await orders.create(userId, key, req.body.eventId, req.body.quantity, req.id);
      if (replay) reply.header('idempotent-replayed', 'true');
      return reply.code(replay ? 200 : 201).header('location', `/orders/${order.id}`).send(order);
    },
  );

  app.get<{ Params: { id: string } }>('/orders/:id', async (req) => {
    const userId = userIdOf(req);
    if (!isUuid(req.params.id)) throw notFound('Order not found');
    const row = await orders.getRow(req.params.id);
    // 404 (not 403) for other users' orders: don't reveal that the id exists.
    if (!row || row.user_id !== userId) throw notFound('Order not found');
    return toDto(row);
  });

  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    '/orders',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            cursor: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => orders.listForUser(userIdOf(req), req.query.limit ?? 20, req.query.cursor),
  );
}
