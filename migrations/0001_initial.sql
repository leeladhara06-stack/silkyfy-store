CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_hash TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  picture TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_expiry_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  owner_sub TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  cart_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('CREATING','LINK_READY','REVIEW','PAID')),
  customer_json TEXT NOT NULL,
  items_json TEXT NOT NULL,
  subtotal_minor INTEGER NOT NULL,
  shipping_minor INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  payment_url TEXT,
  payment_expires_at INTEGER,
  gateway_transaction_id TEXT UNIQUE,
  paid_at INTEGER,
  next_check_at INTEGER NOT NULL,
  check_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_sub, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS active_cart_idx
  ON orders(owner_sub, cart_hash) WHERE state IN ('CREATING','LINK_READY','REVIEW');
CREATE INDEX IF NOT EXISTS orders_owner_idx ON orders(owner_sub, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_recheck_idx ON orders(state, next_check_at);
