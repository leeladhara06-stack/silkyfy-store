-- COD requests are distinct from online payment transactions.
CREATE TABLE IF NOT EXISTS cod_orders (
  id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  customer_json TEXT NOT NULL,
  items_json TEXT NOT NULL,
  subtotal_minor INTEGER NOT NULL CHECK(subtotal_minor > 0),
  shipping_minor INTEGER NOT NULL CHECK(shipping_minor >= 0),
  amount_minor INTEGER NOT NULL CHECK(amount_minor = subtotal_minor + shipping_minor),
  UNIQUE(owner_sub, idempotency_key)
);
CREATE INDEX IF NOT EXISTS cod_orders_owner_idx ON cod_orders(owner_sub, created_at DESC);
