import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiHandler } from '../shared/api-handler.js';
import { createInitializer, SCHEMA_STATEMENTS } from '../shared/schema.js';
import { createNodeD1Adapter } from '../server/d1-adapter.js';
import { initDatabase } from '../server/db.js';
import { hashPin, isValidPinFormat } from '../shared/auth.js';
import { clearGeoCaches } from '../server/geo.js';

const ADMIN_PIN = '246813';
const COURIER_PIN = '135790';
const PEPPER = 'test-pepper-secret-0123456789abcdef-0123456789abcdef';

function makeMatrix(points) {
  const n = points.length;
  const mk = (val) => Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0 : val)));
  return { distances: mk(1200), durations: mk(180) };
}

function createHarness() {
  clearGeoCaches();
  const sqlite = initDatabase({ dbPath: ':memory:' });
  const db = createNodeD1Adapter(sqlite);
  const api = createApiHandler({
    db,
    env: {
      AUTH_PEPPER: PEPPER,
      ADMIN_PIN,
      COURIER_PIN,
      ALLOWED_ORIGINS: 'https://toko.github.io',
    },
    deps: {
      localMode: false,
      seed: false,
      routeMatrixFn: async (points) => makeMatrix(points),
      legacyVerifyPin: () => ({ ok: false }),
    },
  });

  async function handle(path, { method = 'GET', token, body, headers = {}, clientIp = '203.0.113.7' } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const req = new Request(`https://api.example.workers.dev${path}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await api.handle(req, { clientIp });
    return { status: res.status, data: await res.json() };
  }

  async function login(role) {
    const res = await handle('/api/auth/login', {
      method: 'POST',
      body: { pin: role === 'admin' ? ADMIN_PIN : COURIER_PIN, role },
    });
    assert.equal(res.status, 200);
    return res.data.token;
  }

  return { handle, login, db, sqlite, api };
}

test('posisi live Kurir: RBAC ketat, throttle server, hanya Admin membaca via /api/sync', async () => {
  const { handle, login, sqlite } = createHarness();
  const adminToken = await login('admin');
  const courierToken = await login('courier');

  assert.equal((await handle('/api/courier/location', { method: 'POST', body: { lat: 1, lng: 103 } })).status, 401);
  assert.equal((await handle('/api/courier/location', { method: 'DELETE' })).status, 401);
  assert.equal((await handle('/api/courier/location', {
    method: 'POST', token: adminToken, body: { lat: 1, lng: 103 },
  })).status, 403);
  assert.equal((await handle('/api/courier/location', {
    method: 'POST', token: courierToken, body: { lat: 999, lng: 103 },
  })).status, 400);

  const syncBefore = await handle('/api/sync', { token: adminToken });
  assert.equal(syncBefore.status, 200);
  assert.equal(syncBefore.data.courier_live, null);

  const post = await handle('/api/courier/location', {
    method: 'POST',
    token: courierToken,
    body: { lat: 1.011747, lng: 103.387973, accuracy_m: 24.6 },
  });
  assert.equal(post.status, 200);
  assert.equal(post.data.ok, true);
  assert.equal(post.data.throttled, undefined);

  // Throttle: kirim lagi <10 dtk tidak menulis ulang
  const throttled = await handle('/api/courier/location', {
    method: 'POST',
    token: courierToken,
    body: { lat: 2.0, lng: 103.0 },
  });
  assert.equal(throttled.status, 200);
  assert.equal(throttled.data.throttled, true);

  // Admin membaca posisi pada sinkronisasi penuh DAN saat unchanged
  const fullSync = await handle('/api/sync', { token: adminToken });
  assert.equal(fullSync.data.courier_live.lat, 1.011747);
  assert.equal(fullSync.data.courier_live.lng, 103.387973);
  assert.equal(fullSync.data.courier_live.accuracy_m, 25);
  assert.equal(fullSync.data.courier_live.stale, false);
  assert.ok(fullSync.data.courier_live.age_ms >= 0 && fullSync.data.courier_live.age_ms < 90_000);

  const unchangedSync = await handle('/api/sync', {
    token: adminToken,
    headers: { 'X-State-Version': String(fullSync.data.version), 'X-Last-Event-Id': String(fullSync.data.last_event_id) },
  });
  assert.equal(unchangedSync.data.unchanged, true);
  assert.equal(unchangedSync.data.courier_live.lat, 1.011747);

  // Kurir TIDAK menerima data posisi live di /api/sync miliknya
  const courierSync = await handle('/api/sync', { token: courierToken });
  assert.equal(courierSync.status, 200);
  assert.equal('courier_live' in courierSync.data, false);

  // Stale >90 dtk dan kedaluwarsa >30 mnt
  const now = Date.now();
  sqlite.prepare('UPDATE courier_live_location SET updated_at = ? WHERE id = 1').run(now - 3 * 60_000);
  const stale = await handle('/api/sync', { token: adminToken });
  assert.equal(stale.data.courier_live.stale, true);

  sqlite.prepare('UPDATE courier_live_location SET updated_at = ? WHERE id = 1').run(now - 40 * 60_000);
  const expired = await handle('/api/sync', { token: adminToken });
  assert.equal(expired.data.courier_live, null);

  // Kurir mematikan berbagi -> titik dihapus
  await handle('/api/courier/location', {
    method: 'POST', token: courierToken, body: { lat: 1.02, lng: 103.39 },
  });
  const cleared = await handle('/api/courier/location', { method: 'DELETE', token: courierToken });
  assert.equal(cleared.status, 200);
  assert.equal((await handle('/api/sync', { token: adminToken })).data.courier_live, null);
});

test('migrasi otomatis: database lama tanpa tabel courier_live_location tetap terinisialisasi', async () => {
  const sqlite = initDatabase({ dbPath: ':memory:' });
  sqlite.exec('DROP TABLE IF EXISTS courier_live_location');
  const db = createNodeD1Adapter(sqlite);
  const ensureInitialized = createInitializer({
    db,
    hashPinFn: (pin) => hashPin(pin, PEPPER),
    isValidPinFn: isValidPinFormat,
  });

  const ready = await ensureInitialized({ ADMIN_PIN, COURIER_PIN, AUTH_PEPPER: PEPPER });
  assert.equal(ready, true);
  const table = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='courier_live_location'").get();
  assert.equal(table?.name, 'courier_live_location');
  assert.ok(SCHEMA_STATEMENTS.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS courier_live_location')));
});
