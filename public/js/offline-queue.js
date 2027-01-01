/**
 * Antrean aksi "Selesai Diantar" yang gagal karena sinyal/jaringan terputus.
 *
 * PRIVASI: hanya menyimpan ID pesanan, kode pesanan, waktu, jumlah percobaan,
 * dan pesan error ringkas. TIDAK PERNAH menyimpan nama/HP/alamat/status bayar
 * pelanggan. Server tetap menjadi satu-satunya sumber kebenaran (idempoten
 * lewat `already_completed`), sehingga retry aman jika respons hilang.
 */

export const STORAGE_KEY = 'kas_food_pending_complete';
export const MAX_ITEMS = 50;
const MAX_ERROR_LEN = 120;
const MAX_CODE_LEN = 40;

function getDefaultStorage() {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    id,
    order_code: String(raw.order_code || '').trim().slice(0, MAX_CODE_LEN),
    queuedAt: Number.isFinite(Number(raw.queuedAt)) ? Number(raw.queuedAt) : Date.now(),
    attempts: Math.min(999, Math.max(0, Math.trunc(Number(raw.attempts) || 0))),
    lastError: String(raw.lastError || '').trim().slice(0, MAX_ERROR_LEN),
  };
}

export function createPendingCompleteQueue(storage = getDefaultStorage()) {
  function read() {
    if (!storage) return [];
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        storage.removeItem(STORAGE_KEY);
        return [];
      }
      return parsed
        .map(normalizeItem)
        .filter(Boolean)
        .slice(0, MAX_ITEMS);
    } catch {
      try {
        storage.removeItem(STORAGE_KEY);
      } catch {
        // abaikan
      }
      return [];
    }
  }

  function write(items) {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS)));
    } catch {
      // Kuota penuh / mode privat: antrean tidak bisa dipersisten, aplikasi tetap jalan.
    }
  }

  return {
    list() {
      return read();
    },
    has(id) {
      const target = Number(id);
      return read().some((item) => item.id === target);
    },
    add({ id, order_code = '' }) {
      const normalized = normalizeItem({ id, order_code, queuedAt: Date.now(), attempts: 0 });
      if (!normalized) return null;
      const items = read();
      const existing = items.find((item) => item.id === normalized.id);
      if (existing) {
        existing.order_code = normalized.order_code || existing.order_code;
        write(items);
        return existing;
      }
      items.push(normalized);
      while (items.length > MAX_ITEMS) items.shift();
      write(items);
      return normalized;
    },
    update(id, patch = {}) {
      const target = Number(id);
      const items = read();
      const idx = items.findIndex((item) => item.id === target);
      if (idx < 0) return null;
      const current = items[idx];
      if (patch.order_code !== undefined) {
        current.order_code = String(patch.order_code).trim().slice(0, MAX_CODE_LEN);
      }
      if (patch.attempts !== undefined) {
        current.attempts = Math.min(999, Math.max(0, Math.trunc(Number(patch.attempts) || 0)));
      }
      if (patch.lastError !== undefined) {
        current.lastError = String(patch.lastError || '').trim().slice(0, MAX_ERROR_LEN);
      }
      write(items);
      return current;
    },
    remove(id) {
      const target = Number(id);
      const items = read();
      const next = items.filter((item) => item.id !== target);
      if (next.length === items.length) return false;
      write(next);
      return true;
    },
    clear() {
      if (!storage) return;
      try {
        storage.removeItem(STORAGE_KEY);
      } catch {
        // abaikan
      }
    },
  };
}

export const pendingCompleteQueue = createPendingCompleteQueue();
