# Load test results and a worked bottleneck investigation

Measured on the development machine: **4 vCPU, 16 GB RAM**, all ~13 containers plus k6 on the same
host, each app container limited to 1 CPU. Absolute numbers are small on purpose: the point is
the **method** and the **relative** differences. Run the same tests on your machine or in the cloud.

## Flash sale correctness

`make load-flash` (500 tickets, 6,000 buyers, 300 concurrent virtual users), run many times with
both strategies:

```
inventory after sale: {"totalTickets":500,"available":13,"reservedActive":0,"confirmed":487,"released":54,"invariantHolds":true}
✓ invariant: available + active + confirmed == total
✓ no oversell: confirmed <= total
orders_5xx.....: 0
orders_reserved: 541      <- more than 500: tickets from declined payments (10%) were released and sold again
orders_sold_out: 5459
```

**No oversell and no 5xx in any run.** The saga compensation releases tickets of failed payments,
and other buyers get them.

## Hot row: `INVENTORY_STRATEGY=db` vs `redis`

Same flash sale, 3 orders replicas. Latency of the reservation inside **catalog**:

| Strategy | catalog reserve p50 | catalog reserve p99 | end-to-end create-order p95 |
|---|---|---|---|
| `db` (row lock only) | 61 ms | 824 ms | 1.20 s |
| `redis` (gate + db) | **3.9 ms** | **40 ms** | **0.91 s** |

With `db`, 6,000 transactions queue on one row lock. With the Redis gate, after the tickets are gone,
buyers are rejected in Redis and never wait for that lock. The remaining end-to-end latency comes
from other parts of the system (next section), which is the next bottleneck to attack.

## Worked investigation: "why is create-order ~1 s?"

This is the kind of story to tell in an interview: hypothesis → measurement → next hypothesis.

1. **Symptom.** First flash-sale run: create-order p95 = 1.58 s, throughput ~250 req/s, no errors.
2. **Hypothesis: DB connection pool.** Grafana "DB pool: requests waiting" for orders = **117**
   with a pool of 10.
   → Raise `DB_POOL_MAX` to 40. **Result: no real change.** The pool was a *symptom*: requests
   were queueing somewhere, and the pool queue is where it showed.
3. **Check Postgres directly.** `pg_stat_statements`: every query ~0.2 ms. `pg_stat_activity` during
   the test: almost no active sessions. **Postgres is not the bottleneck.**
4. **Check CPU.** `docker stats`: orders at **95% of its 1-CPU limit**, gateway 64%, postgres 55%.
   A Node.js process runs JavaScript on one core, so this replica is saturated.
5. **Is it our code?** CPU profile (`node --cpu-prof`) under load: most samples idle/GC/syscalls,
   our code ~1–2%. Disabling OpenTelemetry (`OTEL_SDK_DISABLED=true`) improved latency ~10–25%:
   **observability has a cost**, which is why production samples traces (`OTEL_TRACES_SAMPLER_ARG`).
6. **Scale out.** `make scale-orders N=3`: median create-order 690 ms → **450 ms**.
   Throughput stayed ~280 req/s because the **host** (4 vCPUs for k6 + 13 containers) was now
   the limit. In the cloud each pod gets its own CPU, and you would keep scaling and re-measuring.

Takeaways:
- Measure each layer before changing it. The first plausible cause (pool) was wrong.
- A queue shows up where the waiting happens, not where the slow part is.
- Load generator and system under test on the same machine distort results. Run k6 from another machine
  for real numbers.

## Resilience checks (chaos)

| Experiment | Result |
|---|---|
| `kill -9` catalog during traffic | After 5 failures the orders → catalog breaker opens; orders answer **503 in ~10 ms** (before: ~100 ms per failed attempt with retries). Orders are cancelled and their idempotency key released. |
| catalog restarted after `kill -9` | Serves HTTP **1 s** after start. (Before a fix, it waited ~23 s to join the Kafka consumer group before listening, because the killed member's session had to expire first.) |
| Redis stopped | Everything still works (fail open): rate limiter allows, cache reads the DB, inventory falls back to the DB path. **But order latency goes from ~30 ms to ~1.5 s** because every Redis call waits for its 500 ms timeout. See Scenario 5 in the playbook. |
| orders stopped | Gateway answers **503** in ~10 ms (not 500, not a hang). |
| SIGTERM to a service | Shutdown steps: not ready → drain → HTTP close → consumer leave → relay stop → producer flush → pools close. |

## Distributed tracing

With tracing on, one Jaeger trace for a purchase contains ~50 spans across **all 5 services**:

```
gateway        POST /api/orders
orders         POST /orders
catalog        POST /internal/reservations   (+ Redis gate, pg BEGIN/UPDATE/INSERT/COMMIT)
payments       handle order.created          (async, via outbox + Kafka)
orders         handle payment.succeeded
catalog        handle order.confirmed
notifications  handle order.confirmed
```
