// Read-heavy load (90%+ of real traffic is usually reads). Shows the effect of caching.
//   RATE=500 DURATION=2m  k6 run browse.js
import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, createEvent, getToken, makeTokens } from './lib.js';

const RATE = Number(__ENV.RATE || 300);

export const options = {
  scenarios: {
    browse: {
      // OPEN model: new requests arrive at a fixed rate no matter how slow the server is.
      // (A closed model - fixed VUs - hides overload because slow responses slow the test down.)
      executor: 'ramping-arrival-rate',
      startRate: Math.round(RATE / 10),
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 1000,
      stages: [
        { target: RATE, duration: '30s' },
        { target: RATE, duration: __ENV.DURATION || '1m' },
        { target: 0, duration: '10s' },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{name:get-event}': ['p(99)<300'],
  },
};

export function setup() {
  const admin = getToken('k6-admin', 'admin');
  const events = [];
  for (let i = 0; i < 20; i++) events.push(createEvent(admin, 1000, `browse ${i}`).id);
  // Many users: the rate limiter is per user, like real traffic.
  return { events, tokens: makeTokens('k6-browser', 200) };
}

export default function ({ events, tokens }) {
  const params = { headers: { authorization: `Bearer ${tokens[__VU % tokens.length]}` } };
  if (Math.random() < 0.3) {
    check(http.get(`${BASE_URL}/api/events?limit=20`, { ...params, tags: { name: 'list-events' } }), { '200': (r) => r.status === 200 });
  } else {
    // Zipf-like: a few events are much hotter than the rest.
    const idx = Math.floor(Math.pow(Math.random(), 3) * events.length);
    check(http.get(`${BASE_URL}/api/events/${events[idx]}`, { ...params, tags: { name: 'get-event' } }), { '200': (r) => r.status === 200 });
  }
}
