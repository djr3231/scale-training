CREATE TABLE IF NOT EXISTS payments (
  id            uuid PRIMARY KEY,
  order_id      uuid        NOT NULL UNIQUE,   -- natural idempotency key: one payment per order
  user_id       text        NOT NULL,
  amount_cents  integer     NOT NULL,
  status        text        NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  failure_reason text,
  attempts      integer     NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
