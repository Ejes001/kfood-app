import {
  buildClearRateLimitsStatement,
  buildLoginRateDescriptors,
  buildPinChangeRateDescriptors,
  checkRateLimits,
  clearRateLimits,
  createSession,
  extractBearerToken,
  getSessionByToken,
  hashPin,
  isPlausibleLoginPin,
  isStrongSecret,
  isValidPinFormat,
  recordRateLimitFailures,
  sha256Hex,
  verifyPin,
} from './auth.js';
import { createInitializer, getAppMeta } from './schema.js';
import {
  buildRoutedOrdersAsync,
  fetchRouteGeometry,
  geocodeAddress,
  isValidCoord,
  MapsLinkError,
  resolveGoogleMapsLink,
} from './geo.js';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_ORDER_ITEMS = 30;
const VALID_PAYMENT = new Set(['LUNAS', 'BELUM_LUNAS']);
const VALID_DELIVERY = new Set(['BELUM_DIANTAR', 'SELESAI']);
const PROXY_RATE_DESCRIPTOR = { windowMs: 60 * 1000, maxFails: 30, lockMs: 60 * 1000 };
const COURIER_LIVE_MIN_INTERVAL_MS = 10 * 1000;
const COURIER_LIVE_FRESH_MS = 90 * 1000;
const COURIER_LIVE_MAX_AGE_MS = 30 * 60 * 1000;

class HttpError extends Error {
  constructor(status, message, extra = {}, headers = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
    this.headers = headers;
  }
}

function sanitizeText(value, { maxLen = 200, trim = true } = {}) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  const result = trim ? cleaned.trim() : cleaned;
  return result.slice(0, maxLen);
}

function parseOptionalCoords(latRaw, lngRaw) {
  const latEmpty = latRaw === null || latRaw === undefined || latRaw === '';
  const lngEmpty = lngRaw === null || lngRaw === undefined || lngRaw === '';
  if (latEmpty && lngEmpty) return { lat: null, lng: null };
  if (latEmpty !== lngEmpty) {
    throw new HttpError(400, 'Latitude dan longitude harus diisi keduanya atau dikosongkan keduanya.');
  }
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!isValidCoord(lat, lng)) {
    throw new HttpError(400, 'Koordinat peta tidak valid (lat -90..90, lng -180..180).');
  }
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
}

function parseAmount(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 999_999_999 || !Number.isInteger(num)) {
    throw new HttpError(400, 'Nominal pembayaran harus berupa angka bulat tidak negatif.');
  }
  return num;
}

function parseOrderId(raw) {
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'ID pesanan tidak valid.');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'ID pesanan tidak valid.');
  return id;
}

function publicStore(storeRow) {
  return {
    store_name: storeRow.store_name,
    store_address: storeRow.store_address,
    lat: storeRow.lat,
    lng: storeRow.lng,
    updated_at: storeRow.updated_at,
  };
}

function compactOrderForEvent(order) {
  if (!order) return null;
  return {
    id: order.id ?? undefined,
    order_code: order.order_code,
    customer_name: order.customer_name,
    total_amount: order.total_amount,
    payment_status: order.payment_status,
    delivery_status: order.delivery_status,
  };
}

function buildSummary(orders) {
  let activeCount = 0;
  let completedCount = 0;
  let paidCount = 0;
  let unpaidCount = 0;
  let unpaidTotalAmount = 0;
  let activeCodAmount = 0;

  for (const order of orders) {
    if (order.delivery_status === 'SELESAI') {
      completedCount += 1;
    } else {
      activeCount += 1;
      if (order.payment_status === 'BELUM_LUNAS') activeCodAmount += order.total_amount;
    }
    if (order.payment_status === 'LUNAS') paidCount += 1;
    else {
      unpaidCount += 1;
      unpaidTotalAmount += order.total_amount;
    }
  }

  return {
    total_count: orders.length,
    active_count: activeCount,
    completed_count: completedCount,
    paid_count: paidCount,
    unpaid_count: unpaidCount,
    unpaid_total_amount: unpaidTotalAmount,
    active_cod_amount: activeCodAmount,
  };
}

function parseOrderItems(raw) {
  if (raw === undefined) return { provided: false, items: undefined };
  if (raw === null) return { provided: true, items: null };
  if (!Array.isArray(raw)) throw new HttpError(400, 'Daftar item pesanan harus berupa array.');
  if (raw.length > MAX_ORDER_ITEMS) {
    throw new HttpError(400, `Maksimal ${MAX_ORDER_ITEMS} item per pesanan.`);
  }

  const normalized = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HttpError(400, `Format item ke-${i + 1} tidak valid.`);
    }
    const name = sanitizeText(entry.name, { maxLen: 80 });
    if (!name) throw new HttpError(400, `Nama menu pada item ke-${i + 1} wajib diisi.`);
    const qty = Number(entry.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) {
      throw new HttpError(400, `Jumlah (qty) pada "${name}" harus angka bulat 1–999.`);
    }
    const priceEmpty =
      entry.unit_price === null || entry.unit_price === undefined || entry.unit_price === '';
    let unitPrice = null;
    if (!priceEmpty) {
      const priceNum = Number(entry.unit_price);
      if (!Number.isInteger(priceNum) || priceNum < 0 || priceNum > 999_999_999) {
        throw new HttpError(400, `Harga satuan pada "${name}" harus angka bulat tidak negatif.`);
      }
      unitPrice = priceNum;
    }
    normalized.push({ name, qty, unit_price: unitPrice });
  }
  return { provided: true, items: normalized };
}

function formatItemsSummary(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items.map((item) => `${item.qty}x ${item.name}`).join(', ').slice(0, 300);
}

function computeAutoTotal(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  if (items.some((item) => typeof item.unit_price !== 'number')) return null;
  const total = items.reduce((sum, item) => sum + item.qty * item.unit_price, 0);
  if (!Number.isInteger(total) || total < 0 || total > 999_999_999) return null;
  return total;
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_BODY_BYTES) throw new HttpError(413, 'Ukuran data terlalu besar.');

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Ukuran data terlalu besar.');
  }
  if (!text.trim()) return {};

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Format JSON tidak dapat dibaca.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Format JSON tidak valid.');
  }
  return parsed;
}

function parseIntHeader(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (!/^-?\d+$/.test(String(value))) return fallback;
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : fallback;
}

function sanitizeClientId(value) {
  const str = String(value || '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(str) ? str : '';
}

export function createApiHandler({ db, env = {}, deps = {} } = {}) {
  const localMode = Boolean(deps.localMode);
  const geocodeFn = deps.geocodeFn || ((q) => geocodeAddress(q, { fetchImpl: deps.fetchImpl || fetch }));
  const routeMatrixFn = deps.routeMatrixFn;
  const routeGeometryFn = deps.routeGeometryFn;
  const resolveMapsLinkFn =
    deps.resolveMapsLinkFn ||
    ((input) => resolveGoogleMapsLink(input, { fetchImpl: deps.fetchImpl || fetch }));

  const ensureInitialized = createInitializer({
    db,
    hashPinFn: (pin) => hashPin(pin, env.AUTH_PEPPER),
    isValidPinFn: isValidPinFormat,
    onLocalPinGenerated: deps.onLocalPinGenerated,
  });

  async function initReady() {
    await ensureInitialized(env, { seed: Boolean(deps.seed) });
  }

  function getAllowedOriginSet(request) {
    const set = new Set();
    for (const raw of String(env.ALLOWED_ORIGINS || '').split(',')) {
      const trimmed = raw.trim().replace(/\/$/, '');
      if (trimmed) set.add(trimmed);
    }
    if (env.ALLOWED_ORIGIN) set.add(String(env.ALLOWED_ORIGIN).trim().replace(/\/$/, ''));
    try {
      set.add(new URL(request.url).origin);
    } catch {
      // abaikan
    }
    return set;
  }

  function isOriginAllowed(origin, request) {
    if (!origin) return true;
    if (getAllowedOriginSet(request).has(origin.replace(/\/$/, ''))) return true;
    if (localMode && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
    return false;
  }

  function buildCorsHeaders(request, originAllowed) {
    const origin = request.headers.get('origin');
    if (!origin || !originAllowed) return { Vary: 'Origin' };
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-State-Version, X-Last-Event-Id, X-Force-Refresh, X-Client-Id',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
  }

  async function handle(request, context = {}) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (!pathname.startsWith('/api/')) return null;

    const origin = request.headers.get('origin') || '';
    const originAllowed = isOriginAllowed(origin, request);
    const corsHeaders = buildCorsHeaders(request, originAllowed);

    const sendJson = (status, data, extraHeaders = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          ...corsHeaders,
          ...extraHeaders,
        },
      });

    if (!originAllowed) {
      return sendJson(403, { error: 'Origin tidak diizinkan mengakses API ini.' });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const clientIp = context.clientIp || 'unknown';
    const originClientId = sanitizeClientId(request.headers.get('x-client-id'));

    try {
      await initReady();

      if (!isStrongSecret(env.AUTH_PEPPER)) {
        console.error('[Security] AUTH_PEPPER belum diatur di environment/secret server.');
        throw new HttpError(503, 'Konfigurasi keamanan server belum lengkap. Hubungi pemilik toko.');
      }

      const method = request.method || 'GET';

      async function qOne(sql, ...params) {
        return db.prepare(sql).bind(...params).first();
      }
      async function qAll(sql, ...params) {
        const res = await db.prepare(sql).bind(...params).all();
        return res?.results || [];
      }
      async function qRun(sql, ...params) {
        return db.prepare(sql).bind(...params).run();
      }

      function versionBumpStatement() {
        return db
          .prepare(
            'UPDATE app_meta SET state_version = state_version + 1, last_event_id = last_event_id + 1 WHERE id = 1'
          )
          .bind();
      }

      function eventInsertStatement(type, payload, nowIso) {
        return db
          .prepare(
            `INSERT INTO sync_events (id, type, payload_json, created_at)
             SELECT last_event_id, ?, ?, ? FROM app_meta WHERE id = 1`
          )
          .bind(
            type,
            JSON.stringify({ ...payload, origin_client_id: originClientId || undefined }),
            nowIso
          );
      }

      function schedulePostMutationCleanup() {
        // Pembersihan riwayat event & rate limit lama secara oportunistik (~2% mutasi),
        // tidak pernah menggagalkan mutasi yang sudah commit dan dijalankan di latar belakang bila bisa.
        if (Math.random() >= 0.02) return;
        const work = db
          .batch([
            db
              .prepare('DELETE FROM sync_events WHERE id < (SELECT COALESCE(MAX(last_event_id), 0) - 500 FROM app_meta WHERE id = 1)')
              .bind(),
            db
              .prepare('DELETE FROM rate_limits WHERE locked_until > 0 AND locked_until < ?')
              .bind(Date.now()),
          ])
          .catch(() => {});
        if (typeof context?.waitUntil === 'function') {
          context.waitUntil(work);
        } else {
          work.catch(() => {});
        }
      }

      async function getStoreRow() {
        return qOne(
          'SELECT id, store_name, store_address, lat, lng, admin_pin_hash, courier_pin_hash, updated_at FROM store_settings WHERE id = 1'
        );
      }

      async function getCurrentSession() {
        const rawToken = extractBearerToken(request);
        if (!rawToken) return null;
        return getSessionByToken(db, rawToken);
      }

      function requireSession(session) {
        if (!session) {
          throw new HttpError(401, 'Sesi tidak valid atau sudah berakhir. Silakan masuk terlebih dahulu.');
        }
        return session;
      }

      function requireAdmin(session) {
        requireSession(session);
        if (session.role !== 'admin') {
          throw new HttpError(403, 'Aksi ini hanya dapat dilakukan oleh Admin Toko.');
        }
        return session;
      }

      function requireCourier(session) {
        requireSession(session);
        if (session.role !== 'courier') {
          throw new HttpError(403, 'Posisi live hanya dapat dikirim oleh sesi Kurir.');
        }
        return session;
      }

      async function nextOrderSeq() {
        const results = await db.batch([
          db.prepare('UPDATE app_meta SET order_seq = order_seq + 1 WHERE id = 1'),
          db.prepare('SELECT order_seq FROM app_meta WHERE id = 1'),
        ]);
        const seq = Number(results?.[1]?.results?.[0]?.order_seq);
        if (!Number.isInteger(seq) || seq <= 0) {
          throw new Error('Gagal membuat nomor urut pesanan.');
        }
        return seq;
      }

      async function buildOrdersPayload() {
        const storeRow = await getStoreRow();
        const rows = await qAll(
          `SELECT id, order_code, customer_name, customer_phone, items_summary, items_json,
                  total_amount, address, lat, lng, payment_status,
                  delivery_status, delivered_at, notes, created_at, updated_at
           FROM orders
           ORDER BY id ASC`
        );
        const routed = await buildRoutedOrdersAsync(
          { lat: storeRow.lat, lng: storeRow.lng },
          rows,
          { routeMatrixFn, fetchImpl: deps.fetchImpl || fetch }
        );
        return {
          store: publicStore(storeRow),
          active: routed.active,
          completed: routed.completed,
          total_route_km: routed.total_route_km,
          total_route_min: routed.total_route_min,
          distance_source: routed.distance_source,
          summary: buildSummary(rows),
          synced_at: new Date().toISOString(),
        };
      }

      async function getCourierLivePayload(session) {
        if (!session || session.role !== 'admin') return null;
        const row = await qOne(
          'SELECT lat, lng, accuracy_m, updated_at FROM courier_live_location WHERE id = 1'
        );
        if (!row) return null;
        const updatedMs = Number(row.updated_at);
        const ageMs = Math.max(0, Date.now() - updatedMs);
        if (ageMs > COURIER_LIVE_MAX_AGE_MS) return null;
        return {
          lat: Number(row.lat),
          lng: Number(row.lng),
          accuracy_m: row.accuracy_m === null || row.accuracy_m === undefined ? null : Number(row.accuracy_m),
          updated_at: new Date(updatedMs).toISOString(),
          age_ms: ageMs,
          stale: ageMs > COURIER_LIVE_FRESH_MS,
        };
      }

      async function enforceProxyRateLimit(prefix) {
        const descriptors = [{ key: `${prefix}:${clientIp}`.slice(0, 200), ...PROXY_RATE_DESCRIPTOR }];
        const limit = await checkRateLimits(db, descriptors);
        if (!limit.allowed) {
          throw new HttpError(
            429,
            `Terlalu banyak permintaan layanan peta. Coba lagi dalam ${limit.retryAfterSec} detik.`,
            { retry_after_sec: limit.retryAfterSec },
            { 'Retry-After': String(limit.retryAfterSec) }
          );
        }
        await recordRateLimitFailures(db, descriptors);
      }

      // --- Health (publik, minimal info) ---
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(200, { ok: true, app: 'Kurir KAS Food', time: new Date().toISOString() });
      }

      // --- Auth status ---
      if (method === 'GET' && pathname === '/api/auth/status') {
        const session = await getCurrentSession();
        const store = await getStoreRow();
        return sendJson(200, {
          pin_configured: Boolean(store?.admin_pin_hash),
          courier_pin_configured: Boolean(store?.courier_pin_hash),
          authenticated: Boolean(session),
          role: session?.role || null,
          expires_at: session ? new Date(session.expiresAt).toISOString() : null,
        });
      }

      // --- Login Admin / Kurir dengan PIN + Bearer token ---
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(request);
        const rawRole = body.role === undefined ? 'admin' : String(body.role);
        if (rawRole !== 'admin' && rawRole !== 'courier') {
          throw new HttpError(400, 'Peran login tidak valid.');
        }
        const role = rawRole;
        const descriptors = buildLoginRateDescriptors(clientIp, role);

        const limit = await checkRateLimits(db, descriptors);
        if (!limit.allowed) {
          throw new HttpError(
            429,
            `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${limit.retryAfterSec} detik.`,
            { retry_after_sec: limit.retryAfterSec },
            { 'Retry-After': String(limit.retryAfterSec) }
          );
        }

        const store = await getStoreRow();
        const pinHash = role === 'admin' ? store?.admin_pin_hash : store?.courier_pin_hash;
        if (!pinHash) {
          throw new HttpError(
            503,
            role === 'admin'
              ? 'PIN Admin belum dikonfigurasi di server. Pemilik toko harus mengatur secret ADMIN_PIN.'
              : 'PIN Kurir belum dikonfigurasi di server. Admin dapat mengatur PIN Kurir dari menu Pengaturan.'
          );
        }

        const pin = typeof body.pin === 'string' ? body.pin : '';
        let verified = { ok: false, needsRehash: false };
        if (isPlausibleLoginPin(pin)) {
          verified = await verifyPin(pin, pinHash, env.AUTH_PEPPER, {
            legacyVerifyFn: deps.legacyVerifyPin,
          });
        }

        if (!verified.ok) {
          await recordRateLimitFailures(db, descriptors);
          throw new HttpError(401, `PIN ${role === 'admin' ? 'Admin' : 'Kurir'} tidak sesuai.`);
        }

        if (verified.needsRehash) {
          const newHash = await hashPin(pin, env.AUTH_PEPPER);
          const col = role === 'admin' ? 'admin_pin_hash' : 'courier_pin_hash';
          await qRun(
            `UPDATE store_settings SET ${col} = ?, updated_at = ? WHERE id = 1`,
            newHash,
            new Date().toISOString()
          );
        }

        const clearStmt = buildClearRateLimitsStatement(db, descriptors);
        const session = await createSession(db, role, {
          extraStatements: clearStmt ? [clearStmt] : [],
        });
        return sendJson(200, {
          ok: true,
          authenticated: true,
          role,
          token: session.token,
          expires_at: new Date(session.expiresAt).toISOString(),
          pin_configured: true,
        });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const rawToken = extractBearerToken(request);
        if (rawToken && /^[0-9a-f]{64}$/i.test(rawToken)) {
          const tokenHash = await sha256Hex(rawToken.toLowerCase());
          await qRun('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
        }
        return sendJson(200, { ok: true, authenticated: false });
      }

      // Setup PIN publik sengaja TIDAK disediakan agar orang asing tidak bisa mengambil alih akun pertama.
      if (pathname === '/api/auth/setup') {
        return sendJson(404, { error: 'Endpoint tidak ditemukan.' });
      }

      // --- Ganti PIN Admin (Admin only; sesi Admin lain dicabut, sesi saat ini tetap aktif) ---
      if (method === 'PUT' && pathname === '/api/auth/pin') {
        const session = requireAdmin(await getCurrentSession());
        const descriptors = buildPinChangeRateDescriptors(clientIp, 'admin');
        const limit = await checkRateLimits(db, descriptors);
        if (!limit.allowed) {
          throw new HttpError(429, `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${limit.retryAfterSec} detik.`, { retry_after_sec: limit.retryAfterSec });
        }

        const body = await readJsonBody(request);
        const currentPin = String(body.current_pin ?? '');
        const newPin = String(body.new_pin ?? '');
        const confirmPin = body.confirm_pin !== undefined ? String(body.confirm_pin) : newPin;

        if (!isValidPinFormat(newPin)) {
          throw new HttpError(400, 'PIN Admin baru harus terdiri dari 6 hingga 8 digit angka.');
        }
        if (newPin !== confirmPin) throw new HttpError(400, 'Konfirmasi PIN baru tidak cocok.');
        if (currentPin === newPin) throw new HttpError(400, 'PIN baru harus berbeda dari PIN saat ini.');

        const store = await getStoreRow();
        const verified = await verifyPin(currentPin, store?.admin_pin_hash, env.AUTH_PEPPER, {
          legacyVerifyFn: deps.legacyVerifyPin,
        });
        if (!verified.ok) {
          await recordRateLimitFailures(db, descriptors);
          throw new HttpError(401, 'PIN Admin saat ini tidak sesuai.');
        }

        const newHash = await hashPin(newPin, env.AUTH_PEPPER);
        await db.batch([
          db.prepare('UPDATE store_settings SET admin_pin_hash = ?, updated_at = ? WHERE id = 1')
            .bind(newHash, new Date().toISOString()),
          db.prepare('DELETE FROM sessions WHERE role = ? AND token_hash != ?').bind('admin', session.tokenHash),
        ]);
        await clearRateLimits(db, descriptors);
        if (typeof deps.onPinChanged === 'function') {
          try { deps.onPinChanged('admin'); } catch { /* abaikan */ }
        }
        return sendJson(200, { ok: true });
      }

      // --- Ganti PIN Kurir (Admin only + konfirmasi PIN Admin; semua sesi Kurir dicabut) ---
      if (method === 'PUT' && pathname === '/api/auth/courier-pin') {
        requireAdmin(await getCurrentSession());
        const descriptors = buildPinChangeRateDescriptors(clientIp, 'courier-pin');
        const limit = await checkRateLimits(db, descriptors);
        if (!limit.allowed) {
          throw new HttpError(429, `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${limit.retryAfterSec} detik.`, { retry_after_sec: limit.retryAfterSec });
        }

        const body = await readJsonBody(request);
        const adminPin = String(body.current_admin_pin ?? '');
        const newCourierPin = String(body.new_courier_pin ?? '');
        const confirmCourierPin =
          body.confirm_courier_pin !== undefined ? String(body.confirm_courier_pin) : newCourierPin;

        if (!isValidPinFormat(newCourierPin)) {
          throw new HttpError(400, 'PIN Kurir baru harus terdiri dari 6 hingga 8 digit angka.');
        }
        if (newCourierPin !== confirmCourierPin) {
          throw new HttpError(400, 'Konfirmasi PIN Kurir baru tidak cocok.');
        }
        if (newCourierPin === adminPin) {
          throw new HttpError(400, 'PIN Kurir harus berbeda dari PIN Admin demi keamanan.');
        }

        const store = await getStoreRow();
        const verified = await verifyPin(adminPin, store?.admin_pin_hash, env.AUTH_PEPPER, {
          legacyVerifyFn: deps.legacyVerifyPin,
        });
        if (!verified.ok) {
          await recordRateLimitFailures(db, descriptors);
          throw new HttpError(401, 'PIN Admin tidak sesuai.');
        }

        const newHash = await hashPin(newCourierPin, env.AUTH_PEPPER);
        await db.batch([
          db.prepare('UPDATE store_settings SET courier_pin_hash = ?, updated_at = ? WHERE id = 1')
            .bind(newHash, new Date().toISOString()),
          db.prepare('DELETE FROM sessions WHERE role = ?').bind('courier'),
        ]);
        await clearRateLimits(db, descriptors);
        if (typeof deps.onPinChanged === 'function') {
          try { deps.onPinChanged('courier'); } catch { /* abaikan */ }
        }
        return sendJson(200, { ok: true });
      }

      // --- Info jaringan / URL publik (Admin only) ---
      if (method === 'GET' && pathname === '/api/network-info') {
        requireAdmin(await getCurrentSession());
        if (typeof deps.getNetworkInfo === 'function') {
          return sendJson(200, { mode: 'local', ...deps.getNetworkInfo() });
        }
        return sendJson(200, {
          mode: 'online',
          public_url: env.PUBLIC_APP_URL || null,
          port: null,
          localhost_url: null,
          lan: [],
        });
      }

      // --- Pengaturan toko ---
      if (method === 'GET' && pathname === '/api/store') {
        requireSession(await getCurrentSession());
        return sendJson(200, publicStore(await getStoreRow()));
      }

      if (method === 'PUT' && pathname === '/api/store') {
        requireAdmin(await getCurrentSession());
        const body = await readJsonBody(request);
        const storeName = sanitizeText(body.store_name, { maxLen: 80 });
        const storeAddress = sanitizeText(body.store_address, { maxLen: 300 });
        const lat = Number(body.lat);
        const lng = Number(body.lng);

        if (!storeName) throw new HttpError(400, 'Nama toko wajib diisi.');
        if (storeAddress.length < 3) throw new HttpError(400, 'Alamat toko minimal 3 karakter.');
        if (!isValidCoord(lat, lng)) throw new HttpError(400, 'Koordinat titik toko tidak valid.');

        const now = new Date().toISOString();
        const roundedLat = Number(lat.toFixed(6));
        const roundedLng = Number(lng.toFixed(6));
        await db.batch([
          db
            .prepare(
              `UPDATE store_settings
               SET store_name = ?, store_address = ?, lat = ?, lng = ?, updated_at = ?
               WHERE id = 1`
            )
            .bind(storeName, storeAddress, roundedLat, roundedLng, now),
          versionBumpStatement(),
          eventInsertStatement(
            'store:updated',
            {
              store: {
                store_name: storeName,
                store_address: storeAddress,
                lat: roundedLat,
                lng: roundedLng,
                updated_at: now,
              },
            },
            now
          ),
        ]);
        schedulePostMutationCleanup();
        return sendJson(200, {
          store_name: storeName,
          store_address: storeAddress,
          lat: roundedLat,
          lng: roundedLng,
          updated_at: now,
        });
      }

      // --- Sinkronisasi ringan berbasis versi (Admin atau Kurir terautentikasi) ---
      if (method === 'GET' && pathname === '/api/sync') {
        const session = requireSession(await getCurrentSession());
        const courierLive = await getCourierLivePayload(session);
        const liveField = session.role === 'admin' ? { courier_live: courierLive } : {};
        const meta = await getAppMeta(db);
        const stateVersion = Number(meta.state_version);
        const lastEventId = Number(meta.last_event_id);
        const clientVersion = parseIntHeader(request.headers.get('x-state-version'), -1);
        const clientEventId = parseIntHeader(request.headers.get('x-last-event-id'), 0);
        const hasEventCursor = request.headers.get('x-last-event-id') !== null;
        const forceRefresh = request.headers.get('x-force-refresh') === '1';

        if (!forceRefresh && clientVersion === stateVersion) {
          return sendJson(200, {
            unchanged: true,
            ...liveField,
            version: stateVersion,
            last_event_id: lastEventId,
            server_time: new Date().toISOString(),
          });
        }

        const payload = await buildOrdersPayload();
        const events = [];
        let responseLastEventId = lastEventId;
        let hasMore = false;

        if (hasEventCursor && clientEventId >= 0 && clientEventId < lastEventId) {
          const rows = await qAll(
            'SELECT id, type, payload_json FROM sync_events WHERE id > ? ORDER BY id ASC LIMIT 200',
            clientEventId
          );
          for (const row of rows) {
            try {
              events.push({ id: Number(row.id), type: row.type, ...JSON.parse(row.payload_json) });
            } catch {
              // lewati event rusak
            }
          }
          if (rows.length > 0) {
            const maxReturned = Number(rows[rows.length - 1].id);
            if (maxReturned < lastEventId) {
              hasMore = true;
              responseLastEventId = maxReturned;
            }
          }
        }

        return sendJson(200, {
          unchanged: false,
          ...payload,
          ...liveField,
          version: hasMore ? -1 : stateVersion,
          current_version: stateVersion,
          last_event_id: responseLastEventId,
          has_more: hasMore,
          events,
          server_time: new Date().toISOString(),
        });
      }

      // --- Pesanan ---
      if (method === 'GET' && pathname === '/api/orders') {
        requireSession(await getCurrentSession());
        const meta = await getAppMeta(db);
        const payload = await buildOrdersPayload();
        return sendJson(200, {
          ...payload,
          version: Number(meta.state_version),
          last_event_id: Number(meta.last_event_id),
        });
      }

      if (method === 'POST' && pathname === '/api/orders') {
        requireAdmin(await getCurrentSession());
        const body = await readJsonBody(request);

        const customerName = sanitizeText(body.customer_name, { maxLen: 100 });
        const customerPhone = sanitizeText(body.customer_phone || '', { maxLen: 24 });
        const parsedItems = parseOrderItems(body.items);
        let itemsJson = null;
        let itemsSummary = sanitizeText(body.items_summary || '', { maxLen: 300 });
        if (parsedItems.provided) {
          if (parsedItems.items === null) {
            itemsJson = null;
          } else {
            itemsJson = JSON.stringify(parsedItems.items);
            if (parsedItems.items.length > 0) itemsSummary = formatItemsSummary(parsedItems.items);
          }
        }

        const address = sanitizeText(body.address, { maxLen: 300 });
        const notes = sanitizeText(body.notes || '', { maxLen: 300 });
        const autoTotal =
          parsedItems.provided && parsedItems.items ? computeAutoTotal(parsedItems.items) : null;
        const totalAmount =
          body.total_amount !== undefined && body.total_amount !== ''
            ? parseAmount(body.total_amount)
            : parseAmount(autoTotal ?? 0);
        const { lat, lng } = parseOptionalCoords(body.lat, body.lng);
        const paymentStatus = body.payment_status ? String(body.payment_status) : 'BELUM_LUNAS';

        if (!customerName) throw new HttpError(400, 'Nama pelanggan wajib diisi.');
        if (address.length < 3) throw new HttpError(400, 'Alamat pengantaran minimal 3 karakter.');
        if (customerPhone && !/^[0-9+\-\s()]{5,24}$/.test(customerPhone)) {
          throw new HttpError(400, 'Nomor HP/WA hanya boleh berisi angka dan simbol +, -, ().');
        }
        if (!VALID_PAYMENT.has(paymentStatus)) {
          throw new HttpError(400, 'Status pembayaran tidak valid.');
        }

        const seq = await nextOrderSeq();
        const orderCode = `KAS-${String(seq).padStart(3, '0')}`;
        const now = new Date().toISOString();

        const results = await db.batch([
          db
            .prepare(
              `INSERT INTO orders (
                order_code, customer_name, customer_phone, items_summary, items_json,
                total_amount, address, lat, lng, payment_status,
                delivery_status, delivered_at, notes, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BELUM_DIANTAR', NULL, ?, ?, ?)
              RETURNING *`
            )
            .bind(
              orderCode,
              customerName,
              customerPhone,
              itemsSummary,
              itemsJson,
              totalAmount,
              address,
              lat,
              lng,
              paymentStatus,
              notes,
              now,
              now
            ),
          versionBumpStatement(),
          eventInsertStatement(
            'order:created',
            {
              order: {
                order_code: orderCode,
                customer_name: customerName,
                total_amount: totalAmount,
                payment_status: paymentStatus,
                delivery_status: 'BELUM_DIANTAR',
              },
            },
            now
          ),
        ]);
        const createdOrder = results?.[0]?.results?.[0];
        if (!createdOrder) throw new Error('Gagal menyimpan pesanan.');
        schedulePostMutationCleanup();

        return sendJson(201, { order: createdOrder });
      }

      const completeMatch = pathname.match(/^\/api\/orders\/([^/]+)\/complete$/);
      if (method === 'PATCH' && completeMatch) {
        // Kurir & Admin boleh menandai selesai. Field lain dari body sengaja diabaikan total.
        requireSession(await getCurrentSession());
        const orderId = parseOrderId(completeMatch[1]);
        const existing = await qOne('SELECT * FROM orders WHERE id = ?', orderId);
        if (!existing) throw new HttpError(404, 'Pesanan tidak ditemukan.');

        if (existing.delivery_status === 'SELESAI') {
          return sendJson(200, { order: existing, already_completed: true });
        }

        const now = new Date().toISOString();
        const results = await db.batch([
          db
            .prepare(
              `UPDATE orders
               SET delivery_status = 'SELESAI', delivered_at = ?, updated_at = ?
               WHERE id = ? AND delivery_status != 'SELESAI'
               RETURNING *`
            )
            .bind(now, now, orderId),
          versionBumpStatement(),
          eventInsertStatement(
            'order:completed',
            { order: compactOrderForEvent({ ...existing, delivery_status: 'SELESAI', id: orderId }) },
            now
          ),
        ]);
        const updatedOrder = results?.[0]?.results?.[0];
        if (!updatedOrder) {
          const current = await qOne('SELECT * FROM orders WHERE id = ?', orderId);
          return sendJson(200, { order: current, already_completed: true });
        }
        schedulePostMutationCleanup();
        return sendJson(200, { order: updatedOrder, already_completed: false });
      }

      const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
      if (orderMatch && (method === 'PATCH' || method === 'DELETE')) {
        requireAdmin(await getCurrentSession());
        const orderId = parseOrderId(orderMatch[1]);
        const existing = await qOne('SELECT * FROM orders WHERE id = ?', orderId);
        if (!existing) throw new HttpError(404, 'Pesanan tidak ditemukan.');

        if (method === 'DELETE') {
          const now = new Date().toISOString();
          await db.batch([
            db.prepare('DELETE FROM orders WHERE id = ?').bind(orderId),
            versionBumpStatement(),
            eventInsertStatement(
              'order:deleted',
              { id: orderId, order_code: existing.order_code },
              now
            ),
          ]);
          schedulePostMutationCleanup();
          return sendJson(200, { ok: true, id: orderId });
        }

        const body = await readJsonBody(request);
        const next = { ...existing };
        const changedFields = [];

        if (body.customer_name !== undefined) {
          const val = sanitizeText(body.customer_name, { maxLen: 100 });
          if (!val) throw new HttpError(400, 'Nama pelanggan wajib diisi.');
          if (val !== existing.customer_name) changedFields.push('customer_name');
          next.customer_name = val;
        }
        if (body.customer_phone !== undefined) {
          const val = sanitizeText(body.customer_phone, { maxLen: 24 });
          if (val && !/^[0-9+\-\s()]{5,24}$/.test(val)) {
            throw new HttpError(400, 'Nomor HP/WA tidak valid.');
          }
          if (val !== existing.customer_phone) changedFields.push('customer_phone');
          next.customer_phone = val;
        }
        if (body.items_summary !== undefined) {
          const val = sanitizeText(body.items_summary, { maxLen: 300 });
          if (val !== existing.items_summary) changedFields.push('items_summary');
          next.items_summary = val;
        }

        const parsedItems = parseOrderItems(body.items);
        if (parsedItems.provided) {
          const nextJson = parsedItems.items === null ? null : JSON.stringify(parsedItems.items);
          if (nextJson !== existing.items_json) changedFields.push('items_json');
          next.items_json = nextJson;
          if (parsedItems.items && parsedItems.items.length > 0) {
            const generatedSummary = formatItemsSummary(parsedItems.items);
            if (generatedSummary !== next.items_summary) {
              if (!changedFields.includes('items_summary')) changedFields.push('items_summary');
              next.items_summary = generatedSummary;
            }
          }
        }

        if (body.address !== undefined) {
          const val = sanitizeText(body.address, { maxLen: 300 });
          if (val.length < 3) throw new HttpError(400, 'Alamat pengantaran minimal 3 karakter.');
          if (val !== existing.address) changedFields.push('address');
          next.address = val;
        }
        if (body.notes !== undefined) {
          const val = sanitizeText(body.notes, { maxLen: 300 });
          if (val !== existing.notes) changedFields.push('notes');
          next.notes = val;
        }

        if (body.total_amount !== undefined && body.total_amount !== '') {
          const val = parseAmount(body.total_amount);
          if (val !== existing.total_amount) changedFields.push('total_amount');
          next.total_amount = val;
        } else if (parsedItems.provided && parsedItems.items) {
          const autoTotal = computeAutoTotal(parsedItems.items);
          if (autoTotal !== null && autoTotal !== existing.total_amount) {
            changedFields.push('total_amount');
            next.total_amount = autoTotal;
          }
        }

        if (body.lat !== undefined || body.lng !== undefined) {
          const coords = parseOptionalCoords(
            body.lat !== undefined ? body.lat : existing.lat,
            body.lng !== undefined ? body.lng : existing.lng
          );
          if (coords.lat !== existing.lat || coords.lng !== existing.lng) changedFields.push('coords');
          next.lat = coords.lat;
          next.lng = coords.lng;
        }

        if (body.payment_status !== undefined) {
          const val = String(body.payment_status);
          if (!VALID_PAYMENT.has(val)) throw new HttpError(400, 'Status pembayaran tidak valid.');
          if (val !== existing.payment_status) changedFields.push('payment_status');
          next.payment_status = val;
        }

        if (body.delivery_status !== undefined) {
          const val = String(body.delivery_status);
          if (!VALID_DELIVERY.has(val)) throw new HttpError(400, 'Status pengantaran tidak valid.');
          if (val !== existing.delivery_status) changedFields.push('delivery_status');
          next.delivery_status = val;
          next.delivered_at = val === 'SELESAI' ? (existing.delivered_at || new Date().toISOString()) : null;
        }

        if (changedFields.length === 0) {
          return sendJson(200, { order: existing, unchanged: true });
        }

        const now = new Date().toISOString();
        const results = await db.batch([
          db
            .prepare(
              `UPDATE orders
               SET customer_name = ?, customer_phone = ?, items_summary = ?, items_json = ?,
                   total_amount = ?, address = ?, lat = ?, lng = ?, payment_status = ?,
                   delivery_status = ?, delivered_at = ?, notes = ?, updated_at = ?
               WHERE id = ?
               RETURNING *`
            )
            .bind(
              next.customer_name,
              next.customer_phone,
              next.items_summary,
              next.items_json ?? null,
              next.total_amount,
              next.address,
              next.lat,
              next.lng,
              next.payment_status,
              next.delivery_status,
              next.delivered_at,
              next.notes,
              now,
              orderId
            ),
          versionBumpStatement(),
          eventInsertStatement(
            'order:updated',
            {
              order: compactOrderForEvent(next),
              previous_payment_status: existing.payment_status,
              previous_delivery_status: existing.delivery_status,
              changed_fields: changedFields,
            },
            now
          ),
        ]);

        schedulePostMutationCleanup();
        return sendJson(200, { order: results?.[0]?.results?.[0] || next });
      }

      // --- Posisi live Kurir (Kurir only untuk tulis, Admin only untuk baca via /api/sync) ---
      if (method === 'POST' && pathname === '/api/courier/location') {
        requireCourier(await getCurrentSession());
        const body = await readJsonBody(request);
        const lat = Number(body.lat);
        const lng = Number(body.lng);
        if (!isValidCoord(lat, lng)) {
          throw new HttpError(400, 'Koordinat posisi Kurir tidak valid.');
        }
        const accuracyRaw = Number(body.accuracy_m);
        const accuracyM = Number.isFinite(accuracyRaw) && accuracyRaw >= 0 && accuracyRaw <= 10_000
          ? Math.round(accuracyRaw)
          : null;
        const now = Date.now();
        const existing = await qOne('SELECT updated_at FROM courier_live_location WHERE id = 1');
        if (existing && now - Number(existing.updated_at) < COURIER_LIVE_MIN_INTERVAL_MS) {
          return sendJson(200, { ok: true, throttled: true });
        }
        await db
          .prepare(
            `INSERT INTO courier_live_location (id, lat, lng, accuracy_m, updated_at)
             VALUES (1, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               lat = excluded.lat, lng = excluded.lng,
               accuracy_m = excluded.accuracy_m, updated_at = excluded.updated_at`
          )
          .bind(Number(lat.toFixed(6)), Number(lng.toFixed(6)), accuracyM, now)
          .run();
        return sendJson(200, { ok: true, updated_at: new Date(now).toISOString() });
      }

      if (method === 'DELETE' && pathname === '/api/courier/location') {
        requireCourier(await getCurrentSession());
        await db.prepare('DELETE FROM courier_live_location WHERE id = 1').run();
        return sendJson(200, { ok: true });
      }

      // --- Geocode Proxy (Admin only) ---
      if (method === 'GET' && pathname === '/api/geocode') {
        requireAdmin(await getCurrentSession());
        await enforceProxyRateLimit('proxy:geocode');
        const query = sanitizeText(url.searchParams.get('q') || '', { maxLen: 200 });
        if (query.length < 3) {
          throw new HttpError(400, 'Masukkan minimal 3 huruf nama jalan atau lokasi.');
        }
        try {
          const results = await geocodeFn(query);
          return sendJson(200, { results });
        } catch {
          throw new HttpError(
            502,
            'Tidak dapat menghubungi layanan peta. Pastikan internet aktif atau geser pin/isi koordinat manual.'
          );
        }
      }

      // --- Parse & Resolve Google Maps Link / Koordinat (Admin only) ---
      if (method === 'POST' && pathname === '/api/parse-maps-link') {
        requireAdmin(await getCurrentSession());
        await enforceProxyRateLimit('proxy:maps');
        const body = await readJsonBody(request);
        const input = sanitizeText(body.input || '', { maxLen: 1000 });
        if (!input) {
          throw new HttpError(400, 'Tempel koordinat atau link Google Maps terlebih dahulu.');
        }
        try {
          const parsed = await resolveMapsLinkFn(input);
          return sendJson(200, parsed);
        } catch (err) {
          if (err instanceof MapsLinkError) throw new HttpError(err.status, err.message);
          throw new HttpError(422, 'Koordinat dari link Google Maps belum dapat dibaca.');
        }
      }

      // --- Geometri Polyline Rute (Admin atau Kurir terautentikasi) ---
      if (method === 'GET' && pathname === '/api/route-geometry') {
        requireSession(await getCurrentSession());
        const payload = await buildOrdersPayload();
        const orderedStops = payload.active.filter(
          (o) => o.route_order !== null && isValidCoord(o.lat, o.lng)
        );
        const stopsMeta = orderedStops.map((o) => ({
          id: o.id,
          order_code: o.order_code,
          route_order: o.route_order,
          lat: o.lat,
          lng: o.lng,
        }));

        if (orderedStops.length === 0) {
          return sendJson(200, { source: 'straight', geometry: null, stops: [] });
        }

        let geometry = null;
        try {
          geometry = routeGeometryFn
            ? await routeGeometryFn(payload.store, orderedStops)
            : await fetchRouteGeometry(payload.store, orderedStops, { fetchImpl: deps.fetchImpl || fetch });
        } catch {
          geometry = null;
        }

        const validGeometry =
          geometry &&
          geometry.type === 'LineString' &&
          Array.isArray(geometry.coordinates) &&
          geometry.coordinates.length >= 2
            ? geometry
            : null;

        return sendJson(200, {
          source: validGeometry ? 'road' : 'straight',
          geometry: validGeometry,
          stops: stopsMeta,
        });
      }

      throw new HttpError(404, 'Endpoint tidak ditemukan.');
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(err.status, { error: err.message, ...err.extra }, err.headers || {});
      }
      console.error('[API Error]', err?.name || 'Error', err?.message || String(err));
      return sendJson(500, { error: 'Terjadi kesalahan internal server.' });
    }
  }

  return { handle };
}
