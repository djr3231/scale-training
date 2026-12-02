// End-to-end tests against a RUNNING stack (docker compose or Kubernetes).
//   BASE_URL=http://localhost:8080 node --test tests/e2e/
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

const tokenFor = async (userId, role = 'user') => (await call('POST', '/auth/token', { body: { userId, role } })).body.token;

async function createEvent(adminToken, totalTickets) {
  const res = await call('POST', '/api/events', {
    token: adminToken,
    body: { name: `E2E ${randomUUID().slice(0, 8)}`, venue: 'Test Arena', startsAt: '2030-01-01T20:00:00Z', priceCents: 1000, totalTickets },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function waitForFinal(token, orderId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await call('GET', `/api/orders/${orderId}`, { token });
    if (['CONFIRMED', 'CANCELLED', 'REJECTED'].includes(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`order ${orderId} did not reach a final state`);
}

let admin;
before(async () => {
  admin = await tokenFor('e2e-admin', 'admin');
});

test('happy path: reserve -> async payment -> final state, with idempotent replay', async () => {
  const event = await createEvent(admin, 10);
  const user = await tokenFor(`e2e-${randomUUID()}`);
  const key = randomUUID();

  const first = await call('POST', '/api/orders', { token: user, body: { eventId: event.id, quantity: 2 }, headers: { 'idempotency-key': key } });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.status, 'RESERVED');
  assert.equal(first.body.amountCents, 2000);

  const replay = await call('POST', '/api/orders', { token: user, body: { eventId: event.id, quantity: 2 }, headers: { 'idempotency-key': key } });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replayed'), 'true');
  assert.equal(replay.body.id, first.body.id);

  const misuse = await call('POST', '/api/orders', { token: user, body: { eventId: event.id, quantity: 3 }, headers: { 'idempotency-key': key } });
  assert.equal(misuse.status, 422);

  const final = await waitForFinal(user, first.body.id);
  assert.ok(['CONFIRMED', 'CANCELLED'].includes(final.status));
});

test('never oversells under concurrency, and inventory invariant holds after the saga settles', async () => {
  const TICKETS = 5;
  const BUYERS = 30;
  const event = await createEvent(admin, TICKETS);
  const buyers = await Promise.all(Array.from({ length: BUYERS }, (_, i) => tokenFor(`e2e-buyer-${i}-${randomUUID()}`)));

  const results = await Promise.all(
    buyers.map((token) =>
      call('POST', '/api/orders', { token, body: { eventId: event.id, quantity: 1 }, headers: { 'idempotency-key': randomUUID() } })
        .then((res) => ({ token, res })),
    ),
  );
  const reserved = results.filter((r) => r.res.status === 201);
  const soldOut = results.filter((r) => r.res.status === 409);
  assert.equal(reserved.length, TICKETS, `expected exactly ${TICKETS} reservations, got ${reserved.length}`);
  assert.equal(soldOut.length, BUYERS - TICKETS);

  await Promise.all(reserved.map((r) => waitForFinal(r.token, r.res.body.id)));
  // Give catalog a moment to process order.cancelled / order.confirmed events.
  let inv;
  for (let i = 0; i < 50; i++) {
    inv = (await call('GET', `/api/events/${event.id}/inventory`, { token: admin })).body;
    if (inv.reservedActive === 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(inv.invariantHolds, true, JSON.stringify(inv));
  assert.equal(inv.reservedActive, 0, JSON.stringify(inv));
  assert.ok(inv.confirmed <= TICKETS);
});

test('auth: orders need a token, identity headers cannot be spoofed, admin routes need admin', async () => {
  assert.equal((await call('GET', '/api/orders')).status, 401);
  const user = await tokenFor(`e2e-${randomUUID()}`);
  const spoof = await call('POST', '/api/events', { token: user, headers: { 'x-user-role': 'admin' }, body: {} });
  assert.equal(spoof.status, 403);
});

test('users cannot read other users orders', async () => {
  const event = await createEvent(admin, 5);
  const alice = await tokenFor(`e2e-alice-${randomUUID()}`);
  const bob = await tokenFor(`e2e-bob-${randomUUID()}`);
  const order = await call('POST', '/api/orders', { token: alice, body: { eventId: event.id, quantity: 1 }, headers: { 'idempotency-key': randomUUID() } });
  assert.equal(order.status, 201);
  assert.equal((await call('GET', `/api/orders/${order.body.id}`, { token: bob })).status, 404);
});

test('rate limiting returns 429 with Retry-After', async () => {
  const user = await tokenFor(`e2e-flood-${randomUUID()}`);
  const responses = await Promise.all(Array.from({ length: 300 }, () => call('GET', '/api/events?limit=1', { token: user })));
  const limited = responses.filter((r) => r.status === 429);
  assert.ok(limited.length > 0, 'expected some 429 responses');
  assert.ok(limited[0].headers.get('retry-after'));
});
