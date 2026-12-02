CREATE TABLE IF NOT EXISTS events (
  id             uuid PRIMARY KEY,
  name           text        NOT NULL,
  venue          text        NOT NULL,
  starts_at      timestamptz NOT NULL,
  price_cents    integer     NOT NULL CHECK (price_cents >= 0),
  total_tickets  integer     NOT NULL CHECK (total_tickets > 0),
  -- The "hot row" during a flash sale: every purchase updates it.
  -- CHECK is the last line of defense against overselling, even if app code has a bug.
  available      integer     NOT NULL CHECK (available >= 0 AND available <= total_tickets),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Keyset pagination: ORDER BY starts_at, id with a (starts_at, id) cursor.
CREATE INDEX IF NOT EXISTS events_starts_at_id_idx ON events (starts_at, id);

CREATE TABLE IF NOT EXISTS reservations (
  order_id    uuid PRIMARY KEY,           -- one reservation per order -> idempotent reserve
  event_id    uuid        NOT NULL REFERENCES events (id),
  quantity    integer     NOT NULL CHECK (quantity >= 0),
  status      text        NOT NULL CHECK (status IN ('ACTIVE', 'CONFIRMED', 'RELEASED')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reservations_event_status_idx ON reservations (event_id, status);
