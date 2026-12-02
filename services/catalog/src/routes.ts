import type { FastifyInstance, FastifyRequest } from 'fastify';
import { badRequest, Cache, forbidden, isUuid, notFound, conflict, uuidv7, type Db } from '@scale/common';
import type { Inventory } from './inventory';

export interface EventDto {
  id: string;
  name: string;
  venue: string;
  startsAt: string;
  priceCents: number;
  totalTickets: number;
  available: number;
}

interface EventRow {
  id: string;
  name: string;
  venue: string;
  starts_at: Date;
  price_cents: number;
  total_tickets: number;
  available: number;
}

const toDto = (r: EventRow): EventDto => ({
  id: r.id,
  name: r.name,
  venue: r.venue,
  startsAt: r.starts_at.toISOString(),
  priceCents: r.price_cents,
  totalTickets: r.total_tickets,
  available: r.available,
});

const EVENT_COLUMNS = 'id, name, venue, starts_at, price_cents, total_tickets, available';

function encodeCursor(e: EventDto): string {
  return Buffer.from(JSON.stringify([e.startsAt, e.id])).toString('base64url');
}
function decodeCursor(cursor: string): [string, string] {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as [string, string];
    if (!Array.isArray(v) || v.length !== 2 || !isUuid(v[1])) throw new Error();
    return v;
  } catch {
    throw badRequest('Invalid cursor');
  }
}

const requireAdmin = (req: FastifyRequest) => {
  if (req.headers['x-user-role'] !== 'admin') throw forbidden('Admin role required');
};

export function registerRoutes(app: FastifyInstance, deps: { db: Db; inventory: Inventory; eventCache: Cache; listCache: Cache }) {
  const { db, inventory, eventCache, listCache } = deps;

  /**
   * List events with KEYSET pagination (WHERE (starts_at, id) > cursor).
   * OFFSET pagination reads and throws away `offset` rows -> page 1000 is slow. Keyset is O(limit).
   * Served from the read replica + a short cache: the list is read-heavy and may be a bit stale.
   */
  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    '/events',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }, cursor: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req) => {
      const limit = req.query.limit ?? 20;
      const cursor = req.query.cursor ? decodeCursor(req.query.cursor) : null;
      const page = await listCache.getOrLoad(`l=${limit}:c=${req.query.cursor ?? ''}`, async () => {
        const { rows } = cursor
          ? await db.read.query<EventRow>(
              `SELECT ${EVENT_COLUMNS} FROM events WHERE (starts_at, id) > ($1, $2) ORDER BY starts_at, id LIMIT $3`,
              [cursor[0], cursor[1], limit],
            )
          : await db.read.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events ORDER BY starts_at, id LIMIT $1`, [limit]);
        const items = rows.map(toDto);
        return { items, nextCursor: items.length === limit ? encodeCursor(items[items.length - 1]!) : null };
      });
      return page;
    },
  );

  /** Single event: cache-aside. `available` may be a few seconds stale - the reservation is the real check. */
  app.get<{ Params: { id: string } }>('/events/:id', async (req) => {
    if (!isUuid(req.params.id)) throw notFound('Event not found');
    const event = await eventCache.getOrLoad(req.params.id, async () => {
      const { rows } = await db.read.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events WHERE id = $1`, [req.params.id]);
      return rows[0] ? toDto(rows[0]) : null;
    });
    if (!event) throw notFound('Event not found');
    return event;
  });

  app.post<{ Body: { name: string; venue: string; startsAt: string; priceCents: number; totalTickets: number } }>(
    '/events',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'venue', 'startsAt', 'priceCents', 'totalTickets'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            venue: { type: 'string', minLength: 1, maxLength: 200 },
            startsAt: { type: 'string', format: 'date-time' },
            priceCents: { type: 'integer', minimum: 0, maximum: 10_000_000 },
            totalTickets: { type: 'integer', minimum: 1, maximum: 10_000_000 },
          },
        },
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body;
      const { rows } = await db.write.query<EventRow>(
        `INSERT INTO events (id, name, venue, starts_at, price_cents, total_tickets, available)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING ${EVENT_COLUMNS}`,
        [uuidv7(), b.name, b.venue, b.startsAt, b.priceCents, b.totalTickets],
      );
      const event = toDto(rows[0]!);
      await inventory.seedGate(event.id, event.available);
      return reply.code(201).send(event);
    },
  );

  /** Admin view to verify the core invariant: available + active + confirmed == total. */
  app.get<{ Params: { id: string } }>('/events/:id/inventory', async (req) => {
    requireAdmin(req);
    if (!isUuid(req.params.id)) throw notFound('Event not found');
    const { rows } = await db.write.query<{
      total_tickets: number; available: number; active: number; confirmed: number; released: number;
    }>(
      `SELECT e.total_tickets, e.available,
              COALESCE(SUM(r.quantity) FILTER (WHERE r.status = 'ACTIVE'), 0)::int    AS active,
              COALESCE(SUM(r.quantity) FILTER (WHERE r.status = 'CONFIRMED'), 0)::int AS confirmed,
              COALESCE(SUM(r.quantity) FILTER (WHERE r.status = 'RELEASED'), 0)::int  AS released
         FROM events e LEFT JOIN reservations r ON r.event_id = e.id
        WHERE e.id = $1 GROUP BY e.id`,
      [req.params.id],
    );
    const r = rows[0];
    if (!r) throw notFound('Event not found');
    return {
      totalTickets: r.total_tickets,
      available: r.available,
      reservedActive: r.active,
      confirmed: r.confirmed,
      released: r.released,
      invariantHolds: r.available + r.active + r.confirmed === r.total_tickets,
    };
  });

  /**
   * INTERNAL (not routed by the gateway): reserve tickets for an order. Idempotent by orderId,
   * so the orders service can safely retry it on timeouts.
   */
  app.post<{ Body: { orderId: string; eventId: string; quantity: number } }>(
    '/internal/reservations',
    {
      schema: {
        body: {
          type: 'object',
          required: ['orderId', 'eventId', 'quantity'],
          properties: {
            orderId: { type: 'string', format: 'uuid' },
            eventId: { type: 'string', format: 'uuid' },
            quantity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (req, reply) => {
      const { orderId, eventId, quantity } = req.body;
      const result = await inventory.reserve(orderId, eventId, quantity);
      switch (result.status) {
        case 'reserved':
          await eventCache.invalidate(eventId);
          return reply.code(result.replay ? 200 : 201).send({
            orderId, eventId, quantity, priceCents: result.priceCents, amountCents: result.priceCents * quantity,
          });
        case 'sold_out':
          throw conflict('sold_out', 'Not enough tickets left');
        case 'released':
          throw conflict('reservation_released', 'This order was already cancelled');
        case 'not_found':
          throw notFound('Event not found');
      }
    },
  );
}
