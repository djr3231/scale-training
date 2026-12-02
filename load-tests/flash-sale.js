// FLASH SALE: many users try to buy few tickets at the same moment.
// What we check:
//   1. no overselling (inventory invariant)          -> correctness
//   2. sold-out answers are FAST (not stuck in DB lock queues) -> compare INVENTORY_STRATEGY=db vs redis
//   3. no 5xx                                        -> resilience
//   TICKETS=500 BUYERS=5000 k6 run flash-sale.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, authHeaders, createEvent, getToken, makeTokens, uid } from './lib.js';

const TICKETS = Number(__ENV.TICKETS || 500);
const BUYERS = Number(__ENV.BUYERS || 5000);
const VUS = Number(__ENV.VUS || 300);

const reserved = new Counter('orders_reserved');
const soldOut = new Counter('orders_sold_out');
const limited = new Counter('orders_rate_limited');
const serverErrors = new Counter('orders_5xx');

export const options = {
  scenarios: {
    rush: { executor: 'shared-iterations', vus: VUS, iterations: BUYERS, maxDuration: '3m' },
  },
  thresholds: {
    orders_5xx: ['count==0'],
    checks: ['rate>0.99'],
    'http_req_duration{name:create-order}': ['p(95)<1000'],
  },
  teardownTimeout: '2m',
};

export function setup() {
  const admin = getToken('k6-admin', 'admin');
  const event = createEvent(admin, TICKETS, 'flash sale');
  return { eventId: event.id, admin, tokens: makeTokens(`k6-buyer-${Date.now()}`, VUS) };
}

export default function ({ eventId, tokens }) {
  const res = http.post(`${BASE_URL}/api/orders`, JSON.stringify({ eventId, quantity: 1 }), {
    ...authHeaders(tokens[(__VU - 1) % tokens.length], { 'idempotency-key': uid() }),
    tags: { name: 'create-order' },
  });
  if (res.status === 201) reserved.add(1);
  else if (res.status === 409) soldOut.add(1);
  else if (res.status === 429) limited.add(1);
  else if (res.status >= 500) serverErrors.add(1);
  check(res, { 'expected status (201/409/429)': (r) => [201, 409, 429].includes(r.status) });
}

export function teardown({ eventId, admin }) {
  // Wait for payments + compensations to settle, then verify the invariant.
  let inv;
  for (let i = 0; i < 60; i++) {
    inv = http.get(`${BASE_URL}/api/events/${eventId}/inventory`, authHeaders(admin)).json();
    if (inv.reservedActive === 0) break;
    sleep(1);
  }
  console.log(`inventory after sale: ${JSON.stringify(inv)}`);
  check(inv, {
    'invariant: available + active + confirmed == total': (i) => i.invariantHolds === true,
    'no oversell: confirmed <= total': (i) => i.confirmed <= TICKETS,
  });
}
