-- Migrasi awal database Kurir KAS Food untuk Cloudflare D1 (SQLite).
-- Tidak berisi PIN dan tidak mengisi data pelanggan contoh.

CREATE TABLE IF NOT EXISTS store_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_name TEXT NOT NULL DEFAULT 'KAS Food',
  store_address TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  admin_pin_hash TEXT,
  courier_pin_hash TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_code TEXT UNIQUE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL DEFAULT '',
  items_summary TEXT NOT NULL DEFAULT '',
  items_json TEXT DEFAULT NULL,
  total_amount INTEGER NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  address TEXT NOT NULL,
  lat REAL,
  lng REAL,
  payment_status TEXT NOT NULL DEFAULT 'BELUM_LUNAS'
    CHECK (payment_status IN ('LUNAS', 'BELUM_LUNAS')),
  delivery_status TEXT NOT NULL DEFAULT 'BELUM_DIANTAR'
    CHECK (delivery_status IN ('BELUM_DIANTAR', 'SELESAI')),
  delivered_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status, id);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'courier')) DEFAULT 'admin',
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS app_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state_version INTEGER NOT NULL DEFAULT 1,
  last_event_id INTEGER NOT NULL DEFAULT 0,
  order_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_events (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO store_settings (id, store_name, store_address, lat, lng, updated_at)
VALUES (1, 'KAS Food', 'Jl. Kemang Raya No. 12, Jakarta Selatan', -6.2615, 106.8142, '2026-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO app_meta (id, state_version, last_event_id, order_seq)
VALUES (1, 1, 0, 0);
