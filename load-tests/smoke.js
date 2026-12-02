// Smoke test: 1 user, full flow, ~30s. Run after every deploy.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL, authHeaders, createEvent, getToken, uid } from './lib.js';

export const options = {
  vus: 1,
  duration: '30s',
  thresholds: {
    checks: ['rate==1.0'],
    http_req_duration: ['p(95)<500'],
  },
};

export function setup() {
  const admin = getToken('k6-admin', 'admin');
  return { eventId: createEvent(admin, 100000, 'smoke').id, token: getToken('k6-smoke-user') };
}

export default function ({ eventId, token }) {
  check(http.get(`${BASE_URL}/api/events?limit=10`, { tags: { name: 'list-events' } }), { 'list 200': (r) => r.status === 200 });
  check(http.get(`${BASE_URL}/api/events/${eventId}`, { tags: { name: 'get-event' } }), { 'event 200': (r) => r.status === 200 });
  const order = http.post(`${BASE_URL}/api/orders`, JSON.stringify({ eventId, quantity: 1 }), {
    ...authHeaders(token, { 'idempotency-key': uid() }),
    tags: { name: 'create-order' },
  });
  check(order, { 'order 201': (r) => r.status === 201 });
  if (order.status === 201) {
    sleep(1);
    const get = http.get(`${BASE_URL}/api/orders/${order.json('id')}`, { ...authHeaders(token), tags: { name: 'get-order' } });
    check(get, { 'order is processed': (r) => ['CONFIRMED', 'CANCELLED'].includes(r.json('status')) });
  }
  sleep(0.5);
}
