/**
 * Skema database SQLite/D1 dan inisialisasi idempoten.
 * Dipakai oleh migrasi D1, server lokal Node.js (node:sqlite), maupun Worker.
 */

export const DEFAULT_STORE = {
  store_name: 'KAS Food',
  store_address: 'Jl. Kemang Raya No. 12, Jakarta Selatan',
  lat: -6.2615,
  lng: 106.8142,
};

export const SEED_ORDERS = [
  {
    customer_name: 'Budi Santoso',
    customer_phone: '081234567801',
    items_summary: '2x Nasi Goreng Spesial, 2x Es Teh Manis',
    total_amount: 64000,
    address: 'Jl. Bangka Raya No. 45, Jakarta Selatan',
    lat: -6.2562,
    lng: 106.8186,
    payment_status: 'BELUM_LUNAS',
    delivery_status: 'BELUM_DIANTAR',
    notes: 'Pagar hitam depan warung',
  },
  {
    customer_name: 'Siti Rahma',
    customer_phone: '081234567802',
    items_summary: '3x Ayam Geprek Sambal Ijo, 1x Tahu Tempe',
    total_amount: 87000,
    address: 'Jl. Ampera Raya No. 8, Ragunan',
    lat: -6.2834,
    lng: 106.8205,
    payment_status: 'LUNAS',
    delivery_status: 'BELUM_DIANTAR',
    notes: 'Titip di pos satpam jika belum keluar',
  },
  {
    customer_name: 'Dimas Pratama',
    customer_phone: '081234567803',
    items_summary: '1x Mie Ayam Bakso, 1x Pangsit Goreng',
    total_amount: 35000,
    address: 'Jl. Bangka II No. 19, Pela Mampang',
    lat: -6.2518,
    lng: 106.8169,
    payment_status: 'BELUM_LUNAS',
    delivery_status: 'BELUM_DIANTAR',
    notes: 'Level pedas sedang',
  },
  {
    customer_name: 'Rina Wijaya',
    customer_phone: '081234567804',
    items_summary: '4x Paket Rice Box Teriyaki',
    total_amount: 120000,
    address: 'Jl. Cilandak KKO No. 27, Pasar Minggu',
    lat: -6.2901,
    lng: 106.8162,
    payment_status: 'LUNAS',
    delivery_status: 'BELUM_DIANTAR',
    notes: 'Hubungi saat sudah di depan kantor',
  },
  {
    customer_name: 'Hendra Gunawan',
    customer_phone: '081234567805',
    items_summary: '2x Soto Betawi, 2x Nasi Putih',
    total_amount: 76000,
    address: 'Jl. Kemang Timur No. 5, Jakarta Selatan',
    lat: -6.2651,
    lng: 106.8235,
    payment_status: 'LUNAS',
    delivery_status: 'SELESAI',
    notes: 'Sudah diterima keluarga',
  },
];

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS store_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    store_name TEXT NOT NULL DEFAULT 'KAS Food',
    store_address TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    admin_pin_hash TEXT,
    courier_pin_hash TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS orders (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_delivery_status ON orders(delivery_status, id)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('admin', 'courier')) DEFAULT 'admin',
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    locked_until INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS app_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_version INTEGER NOT NULL DEFAULT 1,
    last_event_id INTEGER NOT NULL DEFAULT 0,
    order_seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sync_events (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  // Posisi live Kurir: satu baris yang ditimpa, tanpa riwayat & tanpa data pelanggan.
  `CREATE TABLE IF NOT EXISTS courier_live_location (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    accuracy_m REAL,
    updated_at INTEGER NOT NULL
  )`,
];

export function buildEnsureMetaStatement(db) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO app_meta (id, state_version, last_event_id, order_seq)
       SELECT 1, 1, 0, COALESCE(MAX(id), 0) FROM orders`
    )
    .bind();
}

export function buildEnsureStoreStatement(db) {
  return db
    .prepare(
      `INSERT OR IGNORE INTO store_settings
       (id, store_name, store_address, lat, lng, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)`
    )
    .bind(
      DEFAULT_STORE.store_name,
      DEFAULT_STORE.store_address,
      DEFAULT_STORE.lat,
      DEFAULT_STORE.lng,
      new Date().toISOString()
    );
}

export async function applySchema(db) {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));

  // Migrasi ringan idempoten untuk database lama v1.0/v1.1 berdasarkan PRAGMA table_info.
  const columnsOf = async (table) => {
    const res = await db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set((res?.results || []).map((row) => row.name));
  };

  const alters = [];
  const orderCols = await columnsOf('orders');
  if (!orderCols.has('items_json')) {
    alters.push(db.prepare('ALTER TABLE orders ADD COLUMN items_json TEXT DEFAULT NULL'));
  }

  const storeCols = await columnsOf('store_settings');
  if (!storeCols.has('courier_pin_hash')) {
    alters.push(db.prepare('ALTER TABLE store_settings ADD COLUMN courier_pin_hash TEXT'));
  }

  const sessionCols = await columnsOf('sessions');
  if (!sessionCols.has('role')) {
    alters.push(
      db.prepare(`ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'`)
    );
  }

  await db.batch([
    ...alters,
    buildEnsureStoreStatement(db),
    buildEnsureMetaStatement(db),
  ]);
}

export async function getAppMeta(db) {
  const row = await db
    .prepare('SELECT state_version, last_event_id, order_seq FROM app_meta WHERE id = 1')
    .first();
  return row || { state_version: 1, last_event_id: 0, order_seq: 0 };
}

/**
 * Inisialisasi awal database (cache promise per instance db pada level modul via WeakMap).
 * PIN awal HANYA diambil dari env/secret ADMIN_PIN & COURIER_PIN — tidak pernah dari endpoint publik.
 *
 * Cache hanya dipertahankan bila hash PIN Admin & Kurir benar-benar sudah terisi di database.
 * Jika request pertama datang sebelum secret PIN dipasang, cache langsung dibersihkan lagi sehingga
 * request berikutnya tetap bisa menginisialisasi PIN setelah secret tersedia (tidak terjebak status kosong).
 * Pada isolate yang masih hangat dan PIN sudah terisi, tidak ada query init berulang.
 */
const initializedDbCache = new WeakMap();

export function createInitializer({ db, hashPinFn, isValidPinFn, onLocalPinGenerated }) {
  return function ensureInitialized(env, { seed = false } = {}) {
    if (initializedDbCache.has(db)) return initializedDbCache.get(db);

    const promise = (async () => {
      let store = null;
      let schemaReady = false;

      try {
        store = await db
          .prepare(
            `SELECT s.id, s.admin_pin_hash, s.courier_pin_hash
             FROM store_settings s
             INNER JOIN app_meta m ON m.id = 1
             WHERE s.id = 1`
          )
          .first();
        const liveTable = await db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'courier_live_location'`)
          .first();
        schemaReady = Boolean(store && liveTable);
      } catch {
        schemaReady = false;
      }

      if (!schemaReady) {
        await applySchema(db);
        store = await db
          .prepare('SELECT id, admin_pin_hash, courier_pin_hash FROM store_settings WHERE id = 1')
          .first();
      }

      const now = new Date().toISOString();
      const adminPin = isValidPinFn(env.ADMIN_PIN) ? String(env.ADMIN_PIN) : null;
      const courierPin = isValidPinFn(env.COURIER_PIN) ? String(env.COURIER_PIN) : null;
      if (env.ADMIN_PIN && !adminPin) {
        console.error('[Init] ADMIN_PIN diabaikan karena format harus 6–8 digit angka.');
      }
      if (env.COURIER_PIN && !courierPin) {
        console.error('[Init] COURIER_PIN diabaikan karena format harus 6–8 digit angka.');
      }

      const pinUpdates = [];
      if (store && !store.admin_pin_hash && adminPin) {
        pinUpdates.push(['admin_pin_hash', await hashPinFn(adminPin)]);
      }
      if (store && !store.courier_pin_hash && courierPin) {
        pinUpdates.push(['courier_pin_hash', await hashPinFn(courierPin)]);
      }
      for (const [col, hash] of pinUpdates) {
        await db
          .prepare(`UPDATE store_settings SET ${col} = ?, updated_at = ? WHERE id = 1`)
          .bind(hash, now)
          .run();
        if (onLocalPinGenerated) onLocalPinGenerated(col === 'admin_pin_hash' ? 'admin' : 'courier', col);
      }

      if (seed) {
        const countRow = await db.prepare('SELECT COUNT(*) AS count FROM orders').first();
        if (Number(countRow?.count || 0) === 0) {
          const metaRow = await db
            .prepare('SELECT order_seq FROM app_meta WHERE id = 1')
            .first();
          const startSeq = Number(metaRow?.order_seq || 0);
          const stmts = SEED_ORDERS.map((o, idx) => {
            const seq = startSeq + idx + 1;
            const code = `KAS-${String(seq).padStart(3, '0')}`;
            return db
              .prepare(
                `INSERT INTO orders (
                  order_code, customer_name, customer_phone, items_summary,
                  total_amount, address, lat, lng, payment_status,
                  delivery_status, delivered_at, notes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                code,
                o.customer_name,
                o.customer_phone,
                o.items_summary,
                o.total_amount,
                o.address,
                o.lat,
                o.lng,
                o.payment_status,
                o.delivery_status,
                o.delivery_status === 'SELESAI' ? now : null,
                o.notes,
                now,
                now
              );
          });
          stmts.push(
            db
              .prepare(
                'UPDATE app_meta SET order_seq = order_seq + ?, state_version = state_version + 1 WHERE id = 1'
              )
              .bind(SEED_ORDERS.length)
          );
          await db.batch(stmts);
        }
      }

      const after = await db
        .prepare('SELECT admin_pin_hash, courier_pin_hash FROM store_settings WHERE id = 1')
        .first();
      const pinsReady = Boolean(after?.admin_pin_hash && after?.courier_pin_hash);
      return pinsReady;
    })();

    initializedDbCache.set(db, promise);
    promise.then(
      (pinsReady) => {
        if (!pinsReady && initializedDbCache.get(db) === promise) {
          initializedDbCache.delete(db);
        }
      },
      () => {
        if (initializedDbCache.get(db) === promise) {
          initializedDbCache.delete(db);
        }
      }
    );

    return promise;
  };
}
