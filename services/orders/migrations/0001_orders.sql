CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY,               -- UUIDv7: time ordered, doubles as pagination cursor
  user_id          text        NOT NULL,
  event_id         uuid        NOT NULL,
  quantity         integer     NOT NULL CHECK (quantity > 0),
  amount_cents     integer,
  status           text        NOT NULL CHECK (status IN ('PENDING', 'RESERVED', 'CONFIRMED', 'CANCELLED', 'REJECTED')),
  status_reason    text,
  -- Idempotency-Key header. NULL after a failure so the client may retry with the same key.
  idempotency_key  text,
  request_hash     text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- The DB enforces idempotency even if two identical requests race on different replicas.
CREATE UNIQUE INDEX IF NOT EXISTS orders_user_idempotency_uq
  ON orders (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- "My orders" page: WHERE user_id = ? ORDER BY id DESC
CREATE INDEX IF NOT EXISTS orders_user_id_id_idx ON orders (user_id, id DESC);

-- Small partial index for the reaper, which only looks at unfinished orders.
CREATE INDEX IF NOT EXISTS orders_unfinished_idx ON orders (status, updated_at) WHERE status IN ('PENDING', 'RESERVED');
