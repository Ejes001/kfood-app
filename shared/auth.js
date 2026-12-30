/**
 * Autentikasi & rate limiting berbasis Web Crypto + D1 (SQLite).
 * Berjalan identik di Cloudflare Workers maupun Node.js 22+ (tanpa dependensi npm).
 *
 * Catatan desain keamanan untuk Cloudflare Workers Free (CPU 10 ms/request):
 * - PIN di-pepper dengan HMAC-SHA256 memakai secret AUTH_PEPPER (disimpan sebagai Worker Secret,
 *   BUKAN di database D1). Jika database D1 bocor saja, hash tidak bisa di-bruteforce secara offline
 *   tanpa secret pepper.
 * - Dilanjutkan PBKDF2-SHA256 10.000 iterasi dengan salt acak 16 byte (~2 ms CPU, aman di bawah 10 ms).
 * - Sesi memakai token acak 256-bit; server hanya menyimpan SHA-256(token) di tabel sessions.
 * - Rate limit percobaan PIN disimpan di D1 (per IP dan global per peran) sehingga tetap berlaku
 *   lintas lokasi server Cloudflare. Saat terkunci, request langsung ditolak TANPA menulis D1
 *   sehingga serangan brute-force tidak menghabiskan kuota tulis harian.
 */

export const PIN_PATTERN_TEXT = '6–8 digit angka';
export const PBKDF2_ITERATIONS = 10_000;
export const HASH_PREFIX = 'pbkdf2p';

export const SESSION_TTL_MS = {
  admin: 12 * 60 * 60 * 1000, // 12 jam
  courier: 7 * 24 * 60 * 60 * 1000, // 7 hari
};

const LOGIN_IP_POLICY = { windowMs: 5 * 60 * 1000, maxFails: 5, lockMs: 15 * 60 * 1000 };
const LOGIN_GLOBAL_POLICY = { windowMs: 60 * 1000, maxFails: 30, lockMs: 60 * 1000 };
const PIN_CHANGE_IP_POLICY = { windowMs: 5 * 60 * 1000, maxFails: 5, lockMs: 5 * 60 * 1000 };
const PIN_CHANGE_GLOBAL_POLICY = { windowMs: 5 * 60 * 1000, maxFails: 15, lockMs: 5 * 60 * 1000 };

const encoder = new TextEncoder();

export function isValidPinFormat(pin) {
  return typeof pin === 'string' && /^\d{6,8}$/.test(pin);
}

export function isPlausibleLoginPin(pin) {
  // Mengizinkan PIN lama 4–5 digit saat login lokal migrasi; PIN baru selalu 6–8 digit.
  return typeof pin === 'string' && /^\d{4,8}$/.test(pin);
}


export function isStrongSecret(value) {
  return typeof value === 'string' && value.length >= 32;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) {
    throw new Error('Format hex tidak valid.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(text)));
  return bytesToHex(new Uint8Array(digest));
}

export function generateSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToHex(bytes);
}

export function generatePepper() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

async function derivePinHash(pin, pepper, saltBytes, iterations) {
  const pepperKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pepper),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const pepperedPin = new Uint8Array(
    await crypto.subtle.sign('HMAC', pepperKey, encoder.encode(String(pin)))
  );
  const baseKey = await crypto.subtle.importKey('raw', pepperedPin, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    baseKey,
    256
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPin(pin, pepper) {
  if (!isStrongSecret(pepper)) {
    throw new Error('AUTH_PEPPER belum dikonfigurasi atau terlalu pendek (minimal 32 karakter).');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePinHash(pin, pepper, salt, PBKDF2_ITERATIONS);
  return `${HASH_PREFIX}$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(hash)}`;
}

/**
 * Verifikasi PIN. Mendukung hash lama format `scrypt$...` lewat legacyVerifyFn (mode lokal Node)
 * dan mengembalikan needsRehash=true agar hash langsung dinaikkan ke format baru saat login sukses.
 */
export async function verifyPin(pin, storedHash, pepper, { legacyVerifyFn } = {}) {
  if (typeof pin !== 'string' || typeof storedHash !== 'string' || !storedHash) {
    return { ok: false, needsRehash: false };
  }

  if (storedHash.startsWith(`${HASH_PREFIX}$`)) {
    if (!isStrongSecret(pepper)) return { ok: false, needsRehash: false };
    const parts = storedHash.split('$');
    if (parts.length !== 4) return { ok: false, needsRehash: false };
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 200_000) {
      return { ok: false, needsRehash: false };
    }
    try {
      const salt = hexToBytes(parts[2]);
      const expected = hexToBytes(parts[3]);
      const actual = await derivePinHash(pin, pepper, salt, iterations);
      const ok = constantTimeEqual(actual, expected);
      return { ok, needsRehash: ok && iterations !== PBKDF2_ITERATIONS };
    } catch {
      return { ok: false, needsRehash: false };
    }
  }

  if (storedHash.startsWith('scrypt$') && typeof legacyVerifyFn === 'function') {
    try {
      const ok = Boolean(legacyVerifyFn(pin, storedHash));
      return { ok, needsRehash: ok };
    } catch {
      return { ok: false, needsRehash: false };
    }
  }

  return { ok: false, needsRehash: false };
}

export function buildLoginRateDescriptors(clientIp, role) {
  const safeIp = String(clientIp || 'unknown').slice(0, 80);
  return [
    { key: `login:ip:${role}:${safeIp}`, ...LOGIN_IP_POLICY },
    { key: `login:global:${role}`, ...LOGIN_GLOBAL_POLICY },
  ];
}

export function buildPinChangeRateDescriptors(clientIp, scope) {
  const safeIp = String(clientIp || 'unknown').slice(0, 80);
  return [
    { key: `pinchg:ip:${scope}:${safeIp}`, ...PIN_CHANGE_IP_POLICY },
    { key: `pinchg:global:${scope}`, ...PIN_CHANGE_GLOBAL_POLICY },
  ];
}

export async function checkRateLimits(db, descriptors) {
  const now = Date.now();
  if (descriptors.length === 0) return { allowed: true, retryAfterSec: 0 };

  const keys = descriptors.map((d) => d.key);
  const placeholders = keys.map(() => '?').join(', ');
  const res = await db
    .prepare(`SELECT key, window_start, count, locked_until FROM rate_limits WHERE key IN (${placeholders})`)
    .bind(...keys)
    .all();

  const byKey = new Map((res?.results || []).map((row) => [row.key, row]));
  let maxRetryAfterSec = 0;

  for (const item of descriptors) {
    const row = byKey.get(item.key);
    if (!row) continue;

    if (Number(row.locked_until) > now) {
      const retrySec = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 1000));
      if (retrySec > maxRetryAfterSec) maxRetryAfterSec = retrySec;
      continue;
    }

    const inWindow = now - Number(row.window_start) < item.windowMs;
    if (inWindow && Number(row.count) >= item.maxFails) {
      const retrySec = Math.max(
        1,
        Math.ceil((Number(row.window_start) + item.windowMs - now) / 1000)
      );
      if (retrySec > maxRetryAfterSec) maxRetryAfterSec = retrySec;
    }
  }

  return maxRetryAfterSec > 0
    ? { allowed: false, retryAfterSec: maxRetryAfterSec }
    : { allowed: true, retryAfterSec: 0 };
}

export function buildRateLimitFailureStatement(db, item) {
  const now = Date.now();
  const windowMs = Number(item.windowMs);
  const maxFails = Number(item.maxFails);
  const nowPlusLock = now + Number(item.lockMs);
  const initialLock = maxFails <= 1 ? nowPlusLock : 0;

  // Seluruh referensi kolom lama memakai prefix tabel (rate_limits.*) sehingga ekspresi SET
  // tidak saling bergantung pada urutan assignment. Satu UPSERT atomik = tanpa race condition.
  return db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count, locked_until)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         window_start = CASE
           WHEN rate_limits.locked_until > excluded.window_start THEN rate_limits.window_start
           WHEN excluded.window_start - rate_limits.window_start < ? THEN rate_limits.window_start
           ELSE excluded.window_start
         END,
         count = CASE
           WHEN rate_limits.locked_until > excluded.window_start THEN rate_limits.count
           WHEN excluded.window_start - rate_limits.window_start < ? THEN rate_limits.count + 1
           ELSE 1
         END,
         locked_until = CASE
           WHEN rate_limits.locked_until > excluded.window_start THEN rate_limits.locked_until
           WHEN excluded.window_start - rate_limits.window_start < ? THEN
             CASE WHEN rate_limits.count + 1 >= ? THEN ? ELSE 0 END
           ELSE ?
         END`
    )
    .bind(
      item.key,
      now,
      initialLock,
      windowMs,
      windowMs,
      windowMs,
      maxFails,
      nowPlusLock,
      initialLock
    );
}

export async function recordRateLimitFailures(db, descriptors) {
  if (descriptors.length === 0) return;
  const writes = descriptors.map((item) => buildRateLimitFailureStatement(db, item));
  await db.batch(writes);
}

export function buildClearRateLimitsStatement(db, descriptors) {
  const keys = descriptors.map((d) => d.key);
  if (keys.length === 0) return null;
  return db
    .prepare(`DELETE FROM rate_limits WHERE key IN (${keys.map(() => '?').join(', ')})`)
    .bind(...keys);
}

export async function clearRateLimits(db, descriptors) {
  const stmt = buildClearRateLimitsStatement(db, descriptors);
  if (stmt) await stmt.run();
}

export async function createSession(db, role, { extraStatements = [] } = {}) {
  const token = generateSessionToken();
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + (SESSION_TTL_MS[role] || SESSION_TTL_MS.admin);
  const nowIso = new Date(now).toISOString();

  await db.batch([
    ...extraStatements,
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    db
      .prepare('INSERT INTO sessions (token_hash, role, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .bind(tokenHash, role, expiresAt, nowIso),
  ]);

  return { token, expiresAt };
}

export async function getSessionByToken(db, rawToken) {
  if (typeof rawToken !== 'string' || !/^[0-9a-f]{64}$/i.test(rawToken)) return null;
  const tokenHash = await sha256Hex(rawToken.toLowerCase());
  const row = await db
    .prepare('SELECT token_hash, role, expires_at FROM sessions WHERE token_hash = ?')
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    // Tidak menulis DELETE di jalur baca agar hemat kuota tulis D1; dibersihkan saat createSession.
    return null;
  }
  return { tokenHash, role: row.role, expiresAt: Number(row.expires_at) };
}

export function extractBearerToken(request) {
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}
