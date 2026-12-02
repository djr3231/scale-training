CREATE TABLE IF NOT EXISTS notifications (
  id          uuid PRIMARY KEY,
  user_id     text        NOT NULL,
  order_id    uuid        NOT NULL,
  channel     text        NOT NULL,
  template    text        NOT NULL,
  payload     jsonb       NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, sent_at DESC);
