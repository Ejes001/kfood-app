-- Posisi live Kurir (v1.2.1): satu baris yang ditimpa, tanpa riwayat & tanpa data pelanggan.
-- Juga dibuat otomatis oleh shared/schema.js saat Worker/server pertama kali berjalan.

CREATE TABLE IF NOT EXISTS courier_live_location (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy_m REAL,
  updated_at INTEGER NOT NULL
);
