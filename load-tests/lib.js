import http from 'k6/http';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const JSON_HEADERS = { 'content-type': 'application/json' };

export function getToken(userId, role = 'user') {
  const res = http.post(`${BASE_URL}/auth/token`, JSON.stringify({ userId, role }), { headers: JSON_HEADERS, tags: { name: 'auth' } });
  if (res.status !== 200) throw new Error(`token failed: ${res.status} ${res.body}`);
  return res.json('token');
}

export function createEvent(adminToken, totalTickets, name = 'Load test event') {
  const res = http.post(
    `${BASE_URL}/api/events`,
    JSON.stringify({ name, venue: 'k6 Arena', startsAt: '2030-01-01T20:00:00Z', priceCents: 5000, totalTickets }),
    { headers: { ...JSON_HEADERS, authorization: `Bearer ${adminToken}` }, tags: { name: 'create-event' } },
  );
  if (res.status !== 201) throw new Error(`create event failed: ${res.status} ${res.body}`);
  return res.json();
}

export function authHeaders(token, extra = {}) {
  return { headers: { ...JSON_HEADERS, authorization: `Bearer ${token}`, ...extra } };
}

/** Unique-enough id without external libs. */
export function uid() {
  return `${__VU}-${__ITER}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

export function makeTokens(prefix, n) {
  const tokens = [];
  for (let i = 0; i < n; i++) tokens.push(getToken(`${prefix}-${i}`));
  return tokens;
}
