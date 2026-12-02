# Architecture

## Services and ownership

| Service | Owns (database) | Sync API | Consumes | Produces |
|---|---|---|---|---|
| **gateway** | – (Redis: rate limit buckets) | public `/auth`, `/api/*` | – | – |
| **catalog** | `catalog`: events, reservations | `/events`, internal `/internal/reservations` | `order.cancelled`, `order.confirmed` | – |
| **orders** | `orders`: orders, outbox | `/orders` | `payment.succeeded`, `payment.failed` | `order.created`, `order.confirmed`, `order.cancelled` |
| **payments** | `payments`: payments, outbox | debug only | `order.created` | `payment.succeeded`, `payment.failed` |
| **notifications** | `notifications` | debug only | `order.confirmed`, `order.cancelled` | – |

Rules that keep services independent:

- **Database per service.** No service reads another service's tables. Locally all four databases
  live in one Postgres server (to save RAM). In the cloud they can move to separate servers without code changes.
- **Only the gateway is public.** Internal routes (`/internal/*`) are not proxied, and the Helm chart adds
  NetworkPolicies so internal pods accept traffic only from pods of this app.
- **Events are a contract** (`packages/common/src/contracts.ts`). Add fields freely; never remove or
  rename one without a versioning plan, because during a rolling deploy old and new versions run together.

## A purchase, step by step

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant G as Gateway
    participant O as Orders
    participant CA as Catalog
    participant R as Redis
    participant K as Kafka
    participant P as Payments
    participant N as Notifications

    C->>G: POST /api/orders (JWT, Idempotency-Key)
    G->>R: token bucket (Lua)
    G->>O: proxy + x-user-id
    O->>O: INSERT order PENDING (unique user+key)
    O->>CA: POST /internal/reservations (timeout, retry, circuit breaker)
    CA->>R: gate: enough tickets? (Lua, atomic)
    CA->>CA: UPDATE events SET available = available - q WHERE available >= q
    CA-->>O: 201 reserved (price)
    O->>O: TX: order RESERVED + outbox(order.created)
    O-->>C: 201 RESERVED
    O--)K: outbox relay publishes order.created
    K--)P: order.created
    P->>P: charge (outside any DB transaction)
    P--)K: payment.succeeded / payment.failed (via outbox)
    K--)O: payment.*
    O->>O: TX: CONFIRMED + outbox(order.confirmed)<br/>or CANCELLED + outbox(order.cancelled)
    K--)CA: order.cancelled → release tickets (compensation)
    K--)N: order.confirmed / cancelled → email
```

The client gets an answer after step 10 (~30–50 ms). Payment happens **asynchronously**; the client
polls `GET /orders/:id`. (Exercise: push the result with WebSockets/SSE instead.)

### Order state machine

```
PENDING ──reserved──► RESERVED ──payment ok──► CONFIRMED
   │                     │
   ├──sold out──► REJECTED
   └──error / stuck──────┴──payment failed / timeout──► CANCELLED
```

Every transition in SQL is conditional (`UPDATE ... WHERE status = 'RESERVED'`). Duplicate or late
events can never move an order backwards.

## Design decisions and trade-offs

### Correctness under concurrency

| Problem | Solution in this repo | Where |
|---|---|---|
| Two clicks / client retry create two orders | `Idempotency-Key` header + unique index `(user_id, idempotency_key)`. Same key + different body → 422 | `services/orders/src/orders.ts` |
| Overselling | Atomic conditional `UPDATE ... WHERE available >= q` + `CHECK (available >= 0)` as a last line of defense | `services/catalog/src/inventory.ts`, migration |
| Reserve call is retried after a timeout | Reservation PK = `order_id` → reserve is idempotent | `inventory.ts` |
| DB commit + Kafka publish can't be atomic ("dual write") | **Transactional outbox**: event row written in the same transaction; a relay publishes it | `packages/common/src/outbox.ts` |
| Kafka delivers at-least-once | **Inbox / idempotent consumer**: `processed_messages` row in the same transaction as the side effect. Payments uses a natural key instead (`order_id UNIQUE`) | `inbox.ts`, `payments.ts` |
| Cancel event arrives *before* the late reservation | Release writes a `RELEASED` tombstone; the late reserve sees it and refuses | `Inventory.release` |
| A request crashes half way | **Reaper** cancels orders stuck in `PENDING`/`RESERVED` and emits compensation. Runs on all replicas with `FOR UPDATE SKIP LOCKED` | `OrderService.reapStuck` |
| Payment succeeds for an order that was already cancelled | Detected, logged, metric `orders_payment_after_cancel_total`. Refund flow = exercise | `onPaymentSucceeded` |

### Two ways to coordinate many replicas

- **Outbox relay → leader election** with `pg_try_advisory_lock`. One publisher keeps events in
  order; others are hot standbys. Cost: one relay is a throughput ceiling.
- **Reaper → work splitting** with `FOR UPDATE SKIP LOCKED`. Every replica works; locked rows are
  skipped. Cost: no ordering.

Knowing when to use which is a good interview answer.

### The flash-sale hot row

All buyers of one event update **the same row** (`events.available`). Postgres serializes them with a
row lock, so they wait in a queue: latency grows with the number of buyers.

`INVENTORY_STRATEGY=redis` puts an **admission gate** in front: one Lua script atomically checks and
decrements a counter in Redis. When tickets are gone, buyers get "sold out" in ~1 ms and never touch
Postgres. Postgres stays the source of truth and re-checks every request that passes the gate. If Redis
is down, catalog falls back to the DB path (slower, still correct). The keys use `{hash tags}` so the
script also works on Redis Cluster. Measured effect: [LOAD-TEST-RESULTS.md](LOAD-TEST-RESULTS.md).

### Caching

Cache-aside in Redis (`packages/common/src/cache.ts`) with:
- **TTL jitter**: keys written together don't expire together (avalanche).
- **Request coalescing / singleflight**: on a miss, one DB query per process; the other requests wait for it (stampede).
- **Negative caching**: "not found" is cached for 2s (penetration).
- **Fail open**: Redis errors → read from the DB.

`available` in a cached event can be a few seconds stale. That is fine because the reservation is the
strongly consistent check. **Decide per field how stale is OK.**

### Reads

- Keyset pagination everywhere (`WHERE (starts_at, id) > cursor`), never `OFFSET`.
- UUIDv7 primary keys: time ordered → index-friendly inserts, and the id itself is a cursor.
- `DATABASE_READ_URL` sends list queries to a read replica. Reads that must see your own write
  (`GET /orders/:id` right after creating it) go to the primary.

### Resilience

| Mechanism | Where | Why |
|---|---|---|
| Timeouts on every network call | `catalog-client.ts`, gateway proxy, Redis `commandTimeout`, Postgres `statement_timeout` | A slow dependency must not hold your resources forever |
| Retries with exponential backoff + full jitter | `resilience.ts` | Only for idempotent calls; jitter avoids synchronized retry waves |
| Circuit breaker | `resilience.ts`, used by orders → catalog | Fail fast while a dependency is down; give it time to recover |
| Load shedding (`@fastify/under-pressure`) | `http.ts` | When the event loop is overloaded, return 503 quickly instead of making everyone slow |
| Rate limiting (token bucket in Redis) | `gateway/src/rate-limiter.ts` | Protect the system from one noisy client; shared across gateway replicas |
| DLQ | `kafka.ts` | One bad message must not block a partition forever |
| Graceful shutdown | `shutdown.ts` | Not ready → drain → stop consumers → flush producer → close pools |
| Liveness vs. readiness | `http.ts` | Liveness never checks dependencies (a DB blip must not restart every pod) |

### Observability

- **Metrics** (`/metrics` on every service): RED metrics per route, plus business metrics
  (orders by outcome, reservations by strategy, payments, outbox backlog, consumer lag, pool waiting,
  circuit state, cache hit ratio).
- **Tracing**: OpenTelemetry auto-instrumentation (HTTP, pg, ioredis, kafkajs, pino). The outbox
  stores the W3C `traceparent` inside the event, so **one trace covers the whole saga**: gateway →
  orders → catalog → payments → orders → catalog → notifications.
- **Logs**: JSON, one line per request, with `x-request-id` propagated across services.

## What is intentionally missing

These are left as exercises (see the playbook): real identity provider, service mesh / mTLS, refunds,
pushing results to clients, multi-region, schema registry for events, PgBouncer, partitioned tables,
CDC (Debezium) instead of polling the outbox.
