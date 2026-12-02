# scale-training

A small but **realistic distributed backend** for practicing microservices, cloud deployment
and high-scale design. The domain is **event ticketing with flash sales**: many people try to buy
few tickets at the same second. That is the classic "design for scale" interview problem.

The code is meant to be **read, broken, measured and extended**. Every scaling technique in the
code has a comment that explains *why* it is there, and [docs/SCALING-PLAYBOOK.md](docs/SCALING-PLAYBOOK.md)
turns them into interview-style exercises.

```
client ──► gateway ──► catalog  (events, inventory)  ◄── Redis gate / cache
              │    └─► orders   (idempotency, saga)   ──► outbox ──► Kafka
              │                                                      │
              └ JWT + rate limit (Redis)        payments ◄───────────┤ order.created
                                                orders   ◄───────────┤ payment.*
                                                catalog  ◄───────────┤ order.cancelled (compensation)
                                                notifications ◄──────┘ order.confirmed/cancelled
```

## What is inside

| Area | What you can practice |
|---|---|
| **Services** | 5 TypeScript/Node.js services (Fastify), database-per-service, sync HTTP + async Kafka |
| **Consistency** | Transactional outbox, idempotent consumers (inbox), Saga with compensation, idempotency keys, conditional state transitions |
| **Hot spots** | Flash-sale "hot row": Postgres row lock vs. Redis admission gate (switch with `INVENTORY_STRATEGY`) |
| **Resilience** | Timeouts, retries with jitter, circuit breaker, DLQ, load shedding, graceful shutdown, fail-open dependencies, reaper for stuck work |
| **Performance** | Cache-aside with stampede protection + negative caching, keyset pagination, UUIDv7, connection pools, read-replica routing |
| **Edge** | API gateway, JWT auth, distributed token-bucket rate limiter (Redis + Lua) |
| **Observability** | Prometheus metrics + Grafana dashboard (26 panels), OpenTelemetry tracing across HTTP **and Kafka** (Jaeger), structured logs |
| **Load testing** | k6: smoke, read-heavy browse, flash sale (with correctness check), stress-to-break |
| **Deploy** | Docker multi-stage, Docker Compose, Helm chart (HPA, PDB, KEDA, NetworkPolicy, probes, zero-downtime rollouts), Terraform for AWS (VPC, EKS, RDS, ElastiCache, MSK, ECR, Secrets Manager), GitHub Actions CI |

## Quick start (local, ~2 minutes)

Requirements: Docker (with Compose v2), Node.js 22, ~6 GB free RAM.

```bash
npm ci
make up          # builds images and starts 15 containers
make seed        # creates sample events
make e2e         # end-to-end tests (5 tests, includes a no-oversell concurrency test)
make load-flash  # flash sale: 6000 buyers, 500 tickets
```

| URL | What |
|---|---|
| http://localhost:8080 | API gateway (the only public entry point) |
| http://localhost:3000 | Grafana → "Scale Training - System Overview" |
| http://localhost:16686 | Jaeger traces (search service `notifications` to see a full saga) |
| http://localhost:9090 | Prometheus |
| http://localhost:8081 | Kafka UI (`docker compose --profile tools up -d redpanda-console`) |

### Try the API

```bash
# dev login (returns a JWT). role=admin can create events.
ADMIN=$(curl -s -XPOST localhost:8080/auth/token -H 'content-type: application/json' \
  -d '{"userId":"boss","role":"admin"}' | jq -r .token)
USER=$(curl -s -XPOST localhost:8080/auth/token -H 'content-type: application/json' \
  -d '{"userId":"alice"}' | jq -r .token)

EVENT=$(curl -s -XPOST localhost:8080/api/events -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' \
  -d '{"name":"Concert","venue":"Arena","startsAt":"2030-06-01T20:00:00Z","priceCents":5000,"totalTickets":100}' | jq -r .id)

# Buy. Idempotency-Key is REQUIRED: send the same request twice -> one order.
curl -s -XPOST localhost:8080/api/orders -H "authorization: Bearer $USER" \
  -H "idempotency-key: $(uuidgen)" -H 'content-type: application/json' \
  -d "{\"eventId\":\"$EVENT\",\"quantity\":2}" | jq

# The order is RESERVED; payment runs async over Kafka. Poll:
curl -s localhost:8080/api/orders -H "authorization: Bearer $USER" | jq '.items[0].status'   # CONFIRMED / CANCELLED

# Admin: check the core invariant available + reserved + confirmed == total
curl -s localhost:8080/api/events/$EVENT/inventory -H "authorization: Bearer $ADMIN" | jq
```

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/auth/token` | – | Dev login. Disable with `AUTH_DEV_LOGIN=false` |
| GET | `/api/events?limit&cursor` | optional | Keyset pagination, cached 5s |
| GET | `/api/events/:id` | optional | Cache-aside |
| POST | `/api/events` | admin | |
| GET | `/api/events/:id/inventory` | admin | Invariant check |
| POST | `/api/orders` | user | Header `Idempotency-Key` required. 201 / 200 (replay) / 409 sold out / 422 key reused / 503 retry |
| GET | `/api/orders/:id` | user | Own orders only (404 otherwise) |
| GET | `/api/orders?limit&cursor` | user | UUIDv7 id is the cursor |

## Repository layout

```
packages/common/       shared library: http server, db, kafka, outbox, inbox, cache, circuit breaker, tracing
services/gateway/      JWT, rate limiter, reverse proxy
services/catalog/      events + inventory (hot row, Redis gate), compensation consumer
services/orders/       order API, idempotency, saga orchestration via events, reaper
services/payments/     consumes order.created, fake payment provider with fault injection
services/notifications/ pure worker, retries + DLQ
load-tests/            k6 scripts
tests/e2e/             end-to-end tests (node:test) against a running stack
infra/compose/         Postgres init, Prometheus, Grafana provisioning + dashboard
infra/helm/            Helm chart + values for kind and AWS
infra/k8s/             kind cluster config, local stateful dependencies
infra/terraform/aws/   VPC, EKS, RDS, ElastiCache, MSK, ECR, Secrets Manager
docs/                  architecture, scaling playbook, deployment, measured results
```

## Documentation

1. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how a purchase flows through the system, and every design decision with its trade-off.
2. [docs/SCALING-PLAYBOOK.md](docs/SCALING-PLAYBOOK.md): **start here for interview practice.** "Traffic grows x10, what do you do?" as hands-on exercises.
3. [docs/LOAD-TEST-RESULTS.md](docs/LOAD-TEST-RESULTS.md): real measurements and a worked bottleneck investigation.
4. [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): local → Kubernetes (kind) → AWS (EKS) step by step.

## Common commands

`make help` lists everything. The most useful ones:

```bash
make up / down / logs / ps
make test                    # unit tests
make e2e                     # e2e tests (stack must be running)
make load-smoke | load-browse | load-flash | load-stress
make scale-orders N=3        # horizontal scaling
make chaos-kill-catalog      # see the circuit breaker open and close
make chaos-stop-redis        # see fail-open behaviour (and its latency cost)
INVENTORY_STRATEGY=db make restart   # compare the hot-row strategies
make helm-lint k8s-validate tf-validate
```

Configuration is all environment variables. See [.env.example](.env.example).
