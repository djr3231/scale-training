// Seed sample events through the public API.  BASE_URL=http://localhost:8080 node scripts/seed.mjs
const BASE = process.env.BASE_URL ?? 'http://localhost:8080';

const post = async (path, body, token) => {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return res.json();
};

const { token } = await post('/auth/token', { userId: 'seed-admin', role: 'admin' });
const events = [
  { name: 'Rock in the Park', venue: 'Yarkon Park', totalTickets: 20000, priceCents: 35000 },
  { name: 'Jazz Night', venue: 'Barby', totalTickets: 400, priceCents: 15000 },
  { name: 'Flash Sale: Secret Show', venue: 'Zappa', totalTickets: 100, priceCents: 9900 },
  { name: 'Tech Conference', venue: 'Expo Tel Aviv', totalTickets: 5000, priceCents: 50000 },
];
for (const [i, e] of events.entries()) {
  const startsAt = new Date(Date.now() + (i + 7) * 86_400_000).toISOString();
  const created = await post('/api/events', { ...e, startsAt }, token);
  console.log(`created ${created.id}  ${created.name} (${created.totalTickets} tickets)`);
}
