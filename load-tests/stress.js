// STRESS: keep increasing load until the system breaks. Goal: find the knee of the curve
// (where p99 latency or errors jump) and WHICH resource saturates first (watch Grafana).
import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, authHeaders, createEvent, getToken, makeTokens, uid } from './lib.js';

const MAX_RATE = Number(__ENV.MAX_RATE || 2000);

export const options = {
  scenarios: {
    mixed: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 3000,
      stages: [
        { target: MAX_RATE * 0.25, duration: '1m' },
        { target: MAX_RATE * 0.5, duration: '1m' },
        { target: MAX_RATE * 0.75, duration: '1m' },
        { target: MAX_RATE, duration: '1m' },
        { target: 0, duration: '30s' },
      ],
    },
  },
  thresholds: {
    // Not hard limits: we expect to cross them. They mark where the system degraded.
    http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: false }],
    http_req_duration: [{ threshold: 'p(99)<1500', abortOnFail: false }],
  },
};

export function setup() {
  const admin = getToken('k6-admin', 'admin');
  const events = [];
  for (let i = 0; i < 10; i++) events.push(createEvent(admin, 1000000, `stress ${i}`).id);
  return { events, tokens: makeTokens(`k6-stress-${Date.now()}`, 500) };
}

export default function ({ events, tokens }) {
  const token = tokens[__VU % tokens.length];
  const eventId = events[Math.floor(Math.random() * events.length)];
  if (Math.random() < 0.8) {
    check(http.get(`${BASE_URL}/api/events/${eventId}`, { ...authHeaders(token), tags: { name: 'get-event' } }), {
      'read ok': (r) => r.status === 200,
    });
  } else {
    const res = http.post(`${BASE_URL}/api/orders`, JSON.stringify({ eventId, quantity: 1 }), {
      ...authHeaders(token, { 'idempotency-key': uid() }),
      tags: { name: 'create-order' },
    });
    check(res, { 'order ok': (r) => r.status === 201 });
  }
}
