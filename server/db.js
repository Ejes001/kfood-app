import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_STATEMENTS } from '../shared/schema.js';

function addColumnIfMissing(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(ddl);
  }
}

/**
 * Membuka database SQLite lokal (file atau :memory:) dan memastikan skema terbaru tersedia.
 * Inisialisasi PIN dilakukan secara async oleh createInitializer melalui server/index.js
 * memakai PBKDF2 + pepper (hash lama scrypt tetap bisa diverifikasi lalu dinaikkan otomatis).
 */
export function initDatabase({ dbPath = ':memory:' } = {}) {
  if (dbPath && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath || ':memory:');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  for (const sql of SCHEMA_STATEMENTS) {
    db.exec(sql);
  }

  addColumnIfMissing(db, 'orders', 'items_json', 'ALTER TABLE orders ADD COLUMN items_json TEXT DEFAULT NULL');
  addColumnIfMissing(db, 'store_settings', 'courier_pin_hash', 'ALTER TABLE store_settings ADD COLUMN courier_pin_hash TEXT');
  addColumnIfMissing(db, 'sessions', 'role', `ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'`);

  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO store_settings (id, store_name, store_address, lat, lng, updated_at)
     VALUES (1, 'KAS Food', 'Jl. Kemang Raya No. 12, Jakarta Selatan', -6.2615, 106.8142, ?)`
  ).run(nowIso);
  db.prepare(
    `INSERT OR IGNORE INTO app_meta (id, state_version, last_event_id, order_seq)
     SELECT 1, 1, 0, COALESCE(MAX(id), 0) FROM orders`
  ).run();

  return db;
}
