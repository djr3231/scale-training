# Scaling playbook: interview practice on a real system

Each scenario below is a question you may get in a system design or backend interview. For each one:
**reproduce it**, **look** at the numbers, **change** something, **measure** again. That loop is
exactly what interviewers want to hear.

## How to answer "how would you scale this?"

1. **Ask for numbers.** Requests per second? Read/write ratio? Peak vs. average? Latency target (p99)?
   How much data, and how fast does it grow? Consistency needs (can a count be 5s stale)?
2. **Do the math.** Example below.
3. **Find the bottleneck first.** Never "add Kafka" or "add a cache" before saying *what* is saturated:
   CPU? DB connections? Row locks? Network? A single leader? Use the USE method
   (Utilization, Saturation, Errors) for resources and RED (Rate, Errors, Duration) for services.
4. **Give options with trade-offs**, then pick one. "It depends" only counts if you say on *what*.
5. **Say how you will verify it**: which metric, which load test.

### Back-of-envelope for this system

- One Node.js process uses ~1 CPU core. Measured here: one orders replica handles a few hundred
  order requests/s; a simple cached GET is much cheaper.
- **Little's law**: `concurrency = throughput × latency`. 2,000 req/s at 50 ms = 100 requests in flight.
  With a DB pool of 10 per replica and ~3 queries per order, you need several replicas, or the pool
  becomes the queue (that is what we saw, see [LOAD-TEST-RESULTS.md](LOAD-TEST-RESULTS.md)).
- **Postgres connections**: total = replicas × `DB_POOL_MAX`. 30 pods × 10 = 300 → at the default
  `max_connections`. Past that: PgBouncer / RDS Proxy.
- **Kafka**: a consumer group can use at most **#partitions** consumers. 6 partitions → the 7th
  payments replica does nothing.

Open Grafana (http://localhost:3000) during every exercise. The panels are grouped as Traffic,
Business, Async and Resources.

---

## Scenario 1: "Read traffic grows 10x"

**Reproduce:** `make load-browse RATE=300`, then `RATE=1500`.

**Look at:** p99 by route, cache hit ratio, CPU by service, DB pool waiting.

**Talking points**
- Reads are already cached (cache-aside, 5s TTL). Is the hit ratio high? The event list key includes
  the cursor, so deep pages miss more.
- Scale **stateless** services horizontally (catalog, gateway): `docker compose up -d --scale catalog=3`
  or let the HPA do it (CPU 70%).
- Read replicas (`DATABASE_READ_URL`) for what still misses the cache; accept replication lag.
- CDN / HTTP caching (`Cache-Control`, `ETag`) for public, non-personal responses.
- **Hot key**: if one event gets 50% of traffic, every request goes to the *same* Redis key on one shard.
  Add a small in-process (L1) cache with a 1s TTL in front of Redis.

**Exercise:** add an L1 in-memory cache layer to `packages/common/src/cache.ts` (LRU, 1s TTL). Compare the
Redis ops/s and p99 before and after.

## Scenario 2: "Flash sale: 100,000 people, 1,000 tickets, starts at 10:00:00"

**Reproduce:** `make load-flash` with `INVENTORY_STRATEGY=db` and then `=redis`
(`INVENTORY_STRATEGY=db make restart`).

**Look at:** "Inventory reserve p99 latency", "Inventory reservations", 409 vs 201 counts.

**Talking points**
- Correctness first: atomic conditional update + `CHECK` constraint = no oversell, ever.
  The k6 teardown checks the invariant `available + reserved + confirmed == total`.
- The hot row serializes writers. The **Redis gate** rejects the 99% who can't win in ~1 ms, so only
  ~1,000 requests reach Postgres. Measured: catalog reserve p99 went from ~820 ms to ~40 ms.
- Next levels:
  - **Virtual waiting room**: admit users at a fixed rate (token per user, queue position). Protects
    *everything* behind it, not only inventory.
  - **Sharded counters**: split 1,000 tickets into 10 rows/keys of 100; pick one at random.
  - **Async purchase**: accept the request into a queue (202 Accepted), process in order, notify later.
  - Pre-scale before the sale (scheduled scaling): HPAs react in minutes, a sale spike is seconds.
- Fairness and bots: per-user rate limits, one active order per user per event, CAPTCHA.

**Exercise:** implement "max 4 tickets per user per event" without a race condition. (Hint: what
unique constraint or atomic operation makes it safe across replicas?)

## Scenario 3: "Orders p99 is 2 seconds, CPU is fine"

**Reproduce:** `DB_POOL_MAX=2 make restart && make load-flash`.

**Look at:** "DB pool: requests waiting for a connection" vs CPU.

**Talking points**
- Waiting for a pooled connection is invisible in DB metrics: Postgres looks idle, the app is slow.
- Fixes, in order: shorter transactions (no network calls inside a transaction, see how `payments.ts`
  does the provider call outside), fewer queries per request, bigger pool, more replicas, PgBouncer
  in transaction mode / RDS Proxy when the connection count gets too high.
- Use `make psql-orders` and `SELECT * FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;`
  to find the expensive queries.

**Exercise:** a sold-out request still writes twice to the orders DB (INSERT PENDING, UPDATE REJECTED).
Add a fast pre-check that rejects sold-out requests before the INSERT. What consistency risk does it
add, and why is it acceptable?

## Scenario 4: "Payments are slow and the queue grows"

**Reproduce:** `PAYMENT_LATENCY_MS=1500 make restart`, then `make load-flash`.

**Look at:** "Kafka consumer lag", "Kafka messages consumed", orders staying `RESERVED`.

**Talking points**
- Throughput per partition = 1 / handler time. 1.5 s per payment → < 1 msg/s per partition.
- Scale consumers **up to the partition count** (`docker compose up -d --scale payments=3`; in
  Kubernetes, KEDA scales on lag. See `infra/helm/.../autoscaling.yaml`).
- More partitions (decide early: adding partitions later changes key → partition mapping).
- Process several messages of a partition concurrently when order does not matter (different keys).
- Timeouts: `ORDER_PAYMENT_TIMEOUT_SEC` makes the reaper cancel orders that wait too long and
  release the tickets. What happens if the payment succeeds after that? (See metric
  `orders_payment_after_cancel_total`.)

**Exercise:** implement the refund flow: on `payment.succeeded` for a cancelled order, publish
`payment.refund_requested` and handle it in payments.

## Scenario 5: "A dependency goes down"

**Reproduce:** `make chaos-kill-catalog` while `make load-smoke` runs. Then `make chaos-stop-redis`.

**Look at:** "Circuit breaker state", 5xx rate, p99 latency.

**Talking points**
- Catalog down → after 5 failures the breaker opens; orders answers 503 in ~10 ms instead of waiting
  for timeouts. The order is cancelled and its key released, so the client can retry with the same key.
- Redis down → everything still works (rate limiter, cache and gate **fail open**). But each request
  now waits for the 500 ms Redis timeout, several times. Measured: order latency ~30 ms → ~1.5 s.
- **Fail open vs fail closed** is a business decision: a rate limiter for login attempts should
  probably fail *closed*.

**Exercise:** make Redis failures cheap: put a circuit breaker around Redis calls (or use
`enableOfflineQueue: false`) so that when Redis is down, calls fail in ~0 ms. Measure again.

## Scenario 6: "The outbox relay can't keep up"

**Reproduce:** `OUTBOX_POLL_MS=1000 OUTBOX_BATCH_SIZE=10` on orders (add them to compose) + `make load-flash`.

**Look at:** "Outbox backlog".

**Talking points**
- One leader (advisory lock) = ordering + simplicity, but a ceiling.
- Shard the relay: N locks, relay *i* handles rows where `hash(key) % N = i`. Order is kept per key.
- `LISTEN/NOTIFY` to wake the relay immediately instead of polling.
- CDC (Debezium reading the Postgres WAL) instead of polling: no polling load, but more infrastructure.

**Exercise:** implement the sharded relay with `OUTBOX_SHARDS=N`.

## Scenario 7: "The orders table has 2 billion rows"

**Talking points**
- Indexes are already matched to queries (`(user_id, id DESC)`, partial index for the reaper).
- Archive finished orders older than N months to cheap storage (S3 + Athena).
- Postgres **declarative partitioning** by `created_at` month: drop old partitions instead of DELETE.
- **Sharding** by `user_id` when one primary can't take the writes: every query here already filters
  by `user_id` (except the reaper and the admin view, which become scatter-gather).
- Or a distributed SQL DB (Aurora Limitless, CockroachDB, Citus), at a cost.

## Scenario 8: "Deploy 20 times a day with zero downtime"

**Talking points** (see the Helm chart)
- Rolling update with `maxUnavailable: 0`, readiness probes, PDBs, graceful shutdown with a drain delay.
- **Expand / contract** schema migrations: add the new column (nullable) → deploy code that writes both →
  backfill → read the new column → remove the old one. Never rename in one step.
- Event contracts: consumers ignore unknown event types and fields (`runConsumer` skips unknown types).
- Migrations take an advisory lock so many pods starting together don't race. For big teams: run
  migrations as a separate job before the rollout.

## Scenario 9: "Make it multi-region"

**Talking points**
- First ask why: latency for users far away, or surviving a region failure? Each gives a different design.
- Active-passive: async DB replication to a second region, DNS failover; RPO = replication lag.
- Active-active: needs a conflict strategy. Inventory is the hard part. Typical answer: each event's
  inventory has a **home region** (sharding by event), other regions forward the purchase there.
- Kafka: MirrorMaker 2 / MSK Replicator.

## Scenario 10: "Security review"

- The gateway removes client-sent `x-user-id` / `x-user-role` (try to spoof them, the e2e test does).
- Internal services trust those headers **only because** the network is private: NetworkPolicies in the
  chart. Better: mTLS with a service mesh (Linkerd/Istio) or signed internal tokens.
- `AUTH_DEV_LOGIN=false` in production + a real IdP (Cognito/Auth0/Keycloak), validate JWT with JWKS.
- Secrets: Secrets Manager → External Secrets → Kubernetes Secret. Nothing secret in git or images.
- Containers: non-root, read-only root FS, no Linux capabilities (see the Helm chart).

---

## Build exercises (extend the system)

Ordered from small to big:

1. **L1 cache** in front of Redis (Scenario 1).
2. **Per-user ticket limit** without races (Scenario 2).
3. **Redis circuit breaker** (Scenario 5).
4. **Refund flow** (Scenario 4).
5. **Push order status** to the client with Server-Sent Events from the gateway.
6. **Sharded outbox relay** (Scenario 6).
7. **Waiting room service**: issues admission tokens at a fixed rate; gateway checks them for `/api/orders`.
8. **PgBouncer** in compose/Helm and measure with a high replica count.
9. **Seat selection**: change inventory from "N tickets" to specific seats with a 10-minute hold.
   (Per-seat rows, holds with expiry, a different hot spot: popular seats.)
10. **Schema registry** (Avro/Protobuf) for events instead of JSON.

## Using it for other business scenarios

The building blocks are generic. A few mappings:

| Scenario | catalog becomes | orders becomes | payments becomes |
|---|---|---|---|
| E-commerce flash deal | product stock | checkout | payment |
| Food delivery | restaurant capacity / menu | order | courier dispatch |
| Ride hailing | driver availability (geo index) | ride request | matching + pricing |
| Banking transfers | account balance (hot accounts!) | transfer | ledger posting |
| Hotel booking | room-nights per date | reservation | payment |

### Adding a new service (checklist)

1. Copy `services/notifications` (the smallest service) → `services/<name>`; update `package.json` name.
2. Add it to `tsconfig.build.json`, the Dockerfile `COPY .../package.json` list, `docker-compose.yml`,
   `values.yaml` → `services:`, the CI image matrix, Prometheus `dns_sd_configs`.
3. Add `migrations/0001_*.sql`; the common outbox/inbox tables are added automatically.
4. Use the helpers: `createHttpServer`, `createDb` + `runMigrations`, `runConsumer` + `processOnce`,
   `enqueueEvent` + `startOutboxRelay`, `registerShutdown`.
5. Add new event types to `packages/common/src/contracts.ts`.
6. Add metrics for the business outcome, and a panel to the dashboard.
7. Add an e2e test and, if it is on a hot path, a k6 scenario.
