import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createApiHandler } from '../shared/api-handler.js';
import { clearGeoCaches } from '../server/geo.js';
import { verifyLegacyScryptPin } from '../server/auth.js';
import { createNodeD1Adapter } from '../server/d1-adapter.js';
import { initDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';

const ADMIN_PIN = '246813';
const COURIER_PIN = '135790';
const PEPPER = 'test-pepper-secret-0123456789abcdef-0123456789abcdef';
const ALLOWED_ORIGIN = 'https://toko.github.io';

function fakeMatrix(points) {
  const n = points.length;
  const mk = (val) => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : val)));
  return { distances: mk(1500), durations: mk(180) };
}

async function startTestApp(opts = {}) {
  clearGeoCaches();
  const app = createApp({
    dbPath: ':memory:',
    seed: true,
    initialAdminPin: ADMIN_PIN,
    initialCourierPin: COURIER_PIN,
    authPepper: PEPPER,
    allowedOrigins: ALLOWED_ORIGIN,
    geocodeFn: async (q) => [{ display_name: `Hasil uji untuk ${q}`, lat: -6.265, lng: 106.819 }],
    routeMatrixFn: async (points) => fakeMatrix(points),
    routeGeometryFn: async () => null,
    resolveMapsLinkFn: async (input) => ({ input, lat: -6.26, lng: 106.81, source: 'mock' }),
    ...opts,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  async function call(path, { method = 'GET', token, body, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, headers: res.headers, data, raw: text };
  }

  async function login(role = 'admin', pin = role === 'admin' ? ADMIN_PIN : COURIER_PIN) {
    const res = await call('/api/auth/login', { method: 'POST', body: { pin, role } });
    assert.equal(res.status, 200, `Login ${role} gagal: ${res.raw}`);
    assert.equal(res.data.role, role);
    assert.match(res.data.token, /^[0-9a-f]{64}$/);
    return res.data.token;
  }

  return {
    app,
    baseUrl,
    call,
    login,
    close: () => app.close(),
  };
}

function createDirectApi({ seed = false, withPins = true, localMode = false } = {}) {
  clearGeoCaches();
  const sqlite = initDatabase({ dbPath: ':memory:' });
  const db = createNodeD1Adapter(sqlite);
  const env = {
    AUTH_PEPPER: PEPPER,
    ALLOWED_ORIGINS: ALLOWED_ORIGIN,
    PUBLIC_APP_URL: 'https://toko.github.io/kas-food/',
  };
  if (withPins) {
    env.ADMIN_PIN = ADMIN_PIN;
    env.COURIER_PIN = COURIER_PIN;
  }
  const api = createApiHandler({
    db,
    env,
    deps: {
      localMode,
      seed,
      routeMatrixFn: async (points) => fakeMatrix(points),
      legacyVerifyPin: verifyLegacyScryptPin,
    },
  });

  async function handle(path, { method = 'GET', token, body, headers = {}, clientIp = '203.0.113.1' } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const req = new Request(`https://api.example.workers.dev${path}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = await api.handle(req, { clientIp });
    const data = await res.json();
    return { status: res.status, headers: res.headers, data };
  }

  return { db, sqlite, api, handle };
}

// ---------------------------------------------------------------------------
// 1. Perlindungan endpoint untuk anonim
// ---------------------------------------------------------------------------

test('Semua endpoint data pesanan & admin menolak anonim (401) dan setup publik dihapus (404)', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());

  const protectedCalls = [
    ['GET', '/api/orders'],
    ['GET', '/api/sync'],
    ['GET', '/api/store'],
    ['GET', '/api/network-info'],
    ['GET', '/api/geocode?q=Kemang'],
    ['GET', '/api/route-geometry'],
    ['POST', '/api/orders'],
    ['PATCH', '/api/orders/1'],
    ['PATCH', '/api/orders/1/complete'],
    ['DELETE', '/api/orders/1'],
    ['PUT', '/api/store'],
    ['PUT', '/api/auth/pin'],
    ['PUT', '/api/auth/courier-pin'],
    ['POST', '/api/parse-maps-link'],
  ];

  for (const [method, path] of protectedCalls) {
    const res = await ctx.call(path, {
      method,
      body: method === 'GET' ? undefined : { customer_name: 'X', payment_status: 'LUNAS' },
    });
    assert.equal(res.status, 401, `${method} ${path} harus 401 untuk anonim, dapat ${res.status}`);
    assert.equal(res.headers.get('set-cookie'), null, 'Tidak boleh memakai cookie sesi');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // Setup PIN publik tidak tersedia dalam kondisi apa pun
  for (const method of ['GET', 'POST', 'PUT']) {
    const res = await ctx.call('/api/auth/setup', {
      method,
      body: method === 'GET' ? undefined : { pin: '999999' },
    });
    assert.equal(res.status, 404);
  }

  // Endpoint SSE lama sudah dihapus (404 baik tanpa sesi maupun dengan sesi; tidak ada stream terbuka)
  const oldSse = await ctx.call('/api/events');
  assert.equal(oldSse.status, 404);
  const adminToken = await ctx.login('admin');
  const oldSseAuthed = await ctx.call('/api/events', { token: adminToken });
  assert.equal(oldSseAuthed.status, 404);

  // Anonim gagal bila query token ditaruh di URL (token hanya via header Authorization)
  const queryToken = await ctx.call(`/api/orders?token=${adminToken}&access_token=${adminToken}`);
  assert.equal(queryToken.status, 401);

  // Cookie tidak pernah diterima sebagai kredensial
  const cookieAuth = await ctx.call('/api/orders', { headers: { Cookie: `token=${adminToken}; session=${adminToken}` } });
  assert.equal(cookieAuth.status, 401);

  // Health publik tidak membocorkan data pesanan/toko/pelanggan
  const health = await ctx.call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.orders, undefined);
});

test('Ketika secret PIN awal server belum diisi: status pin_configured=false, setup tetap 404, login 503', async () => {
  const ctx = createDirectApi({ withPins: false, seed: false });
  const status = await ctx.handle('/api/auth/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.pin_configured, false);
  assert.equal(status.data.courier_pin_configured, false);
  assert.equal(status.data.authenticated, false);

  const setup = await ctx.handle('/api/auth/setup', { method: 'POST', body: { pin: '123456' } });
  assert.equal(setup.status, 404);

  const login = await ctx.handle('/api/auth/login', { method: 'POST', body: { pin: '123456', role: 'admin' } });
  assert.equal(login.status, 503);
});

// ---------------------------------------------------------------------------
// 2. Hak akses Kurir vs Admin
// ---------------------------------------------------------------------------

test('Kurir hanya bisa baca data pengantaran & complete; complete mengabaikan semua field curian', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());
  const courierToken = await ctx.login('courier');
  const adminToken = await ctx.login('admin');

  // Kurir dapat membaca endpoint operasional
  const orders = await ctx.call('/api/orders', { token: courierToken });
  assert.equal(orders.status, 200);
  assert.ok(orders.data.active.length > 0);
  assert.equal(typeof orders.data.version, 'number');

  const sync = await ctx.call('/api/sync', { token: courierToken });
  assert.equal(sync.status, 200);

  const store = await ctx.call('/api/store', { token: courierToken });
  assert.equal(store.status, 200);
  assert.equal(store.data.store_name, 'KAS Food');
  assert.equal(store.data.admin_pin_hash, undefined);
  assert.equal(store.data.courier_pin_hash, undefined);

  const geom = await ctx.call('/api/route-geometry', { token: courierToken });
  assert.equal(geom.status, 200);
  assert.ok(Array.isArray(geom.data.stops));

  const status = await ctx.call('/api/auth/status', { token: courierToken });
  assert.equal(status.data.authenticated, true);
  assert.equal(status.data.role, 'courier');

  // Kurir DILARANG pada semua endpoint mutasi/konfigurasi/geocode admin
  const orderId = orders.data.active[0].id;
  const forbidden = [
    ['POST', '/api/orders', { customer_name: 'Kurir Bikin', address: 'Jl. Palsu No. 1', total_amount: 1000 }],
    ['PATCH', `/api/orders/${orderId}`, { payment_status: 'LUNAS' }],
    ['PATCH', `/api/orders/${orderId}`, { delivery_status: 'SELESAI' }],
    ['DELETE', `/api/orders/${orderId}`, undefined],
    ['PUT', '/api/store', { store_name: 'Toko Palsu', store_address: 'Alamat palsu', lat: -6.2, lng: 106.8 }],
    ['GET', '/api/network-info', undefined],
    ['GET', '/api/geocode?q=Jakarta', undefined],
    ['POST', '/api/parse-maps-link', { input: '-6.26, 106.81' }],
    ['PUT', '/api/auth/pin', { current_pin: COURIER_PIN, new_pin: '111111', confirm_pin: '111111' }],
    ['PUT', '/api/auth/courier-pin', { current_admin_pin: COURIER_PIN, new_courier_pin: '111111', confirm_courier_pin: '111111' }],
  ];
  for (const [method, path, body] of forbidden) {
    const res = await ctx.call(path, { method, token: courierToken, body });
    assert.equal(res.status, 403, `Kurir ${method} ${path} harus 403, dapat ${res.status}`);
  }

  // complete mengabaikan percobaan mengubah pembayaran / nominal / alamat / HP / nama
  const before = orders.data.active[0];
  assert.equal(before.payment_status, 'BELUM_LUNAS');
  const comp = await ctx.call(`/api/orders/${orderId}/complete`, {
    method: 'PATCH',
    token: courierToken,
    body: {
      payment_status: 'LUNAS',
      total_amount: 1,
      customer_phone: '080000000000',
      customer_name: 'Nama Diubah Kurir',
      address: 'Alamat Palsu',
      delivery_status: 'BELUM_DIANTAR',
      notes: 'Catatan palsu',
    },
  });
  assert.equal(comp.status, 200);
  assert.equal(comp.data.already_completed, false);
  assert.equal(comp.data.order.delivery_status, 'SELESAI');
  assert.equal(comp.data.order.payment_status, 'BELUM_LUNAS');
  assert.equal(comp.data.order.total_amount, before.total_amount);
  assert.equal(comp.data.order.customer_phone, before.customer_phone);
  assert.equal(comp.data.order.customer_name, before.customer_name);
  assert.equal(comp.data.order.address, before.address);
  assert.ok(comp.data.order.delivered_at);

  // Idempoten: complete kedua kali tidak mengubah versi / event berulang
  const comp2 = await ctx.call(`/api/orders/${orderId}/complete`, { method: 'PATCH', token: courierToken });
  assert.equal(comp2.status, 200);
  assert.equal(comp2.data.already_completed, true);

  // PIN Admin tidak bisa dipakai sebagai PIN Kurir dan sebaliknya
  const wrongRole1 = await ctx.call('/api/auth/login', { method: 'POST', body: { pin: ADMIN_PIN, role: 'courier' } });
  assert.equal(wrongRole1.status, 401);
  const wrongRole2 = await ctx.call('/api/auth/login', { method: 'POST', body: { pin: COURIER_PIN, role: 'admin' } });
  assert.equal(wrongRole2.status, 401);
  const badRole = await ctx.call('/api/auth/login', { method: 'POST', body: { pin: ADMIN_PIN, role: 'superadmin' } });
  assert.equal(badRole.status, 400);

  // Verifikasi data asli admin juga tidak berubah oleh percobaan Kurir di atas
  const afterAdmin = await ctx.call('/api/orders', { token: adminToken });
  assert.ok(afterAdmin.data.active.every((o) => o.customer_name !== 'Kurir Bikin' && o.customer_name !== 'Nama Diubah Kurir'));
});

// ---------------------------------------------------------------------------
// 3. CORS & Origin
// ---------------------------------------------------------------------------

test('CORS dibatasi ketat ke ALLOWED_ORIGINS / origin sendiri; origin jahat 403 (GET & preflight)', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());

  const good = await ctx.call('/api/auth/status', { headers: { Origin: ALLOWED_ORIGIN } });
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.equal(good.headers.get('access-control-allow-credentials'), null);

  const preflight = await ctx.call('/api/orders', {
    method: 'OPTIONS',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'Authorization, X-State-Version',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/);

  for (const evil of ['https://evil.example.com', 'https://toko.github.io.evil.com', 'http://toko.github.io']) {
    const evilGet = await ctx.call('/api/orders', { headers: { Origin: evil } });
    assert.equal(evilGet.status, 403, `Origin ${evil} harus 403`);
    assert.equal(evilGet.headers.get('access-control-allow-origin'), null);

    const evilPre = await ctx.call('/api/auth/login', {
      method: 'OPTIONS',
      headers: { Origin: evil, 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(evilPre.status, 403);
    assert.equal(evilPre.headers.get('access-control-allow-origin'), null);
  }

  // Mode Worker produksi (localMode=false) juga menolak origin localhost sembarangan bila tidak didaftarkan
  const direct = createDirectApi({ localMode: false });
  const localOrigin = await direct.handle('/api/auth/status', { headers: { Origin: 'http://localhost:9999' } });
  assert.equal(localOrigin.status, 403);

  // Info jaringan online menampilkan URL publik Pages
  const loginRes = await direct.handle('/api/auth/login', {
    method: 'POST',
    body: { pin: ADMIN_PIN, role: 'admin' },
  });
  const netInfo = await direct.handle('/api/network-info', { token: loginRes.data.token });
  assert.equal(netInfo.status, 200);
  assert.equal(netInfo.data.mode, 'online');
  assert.equal(netInfo.data.public_url, 'https://toko.github.io/kas-food/');
});

// ---------------------------------------------------------------------------
// 4. Brute force / rate limit
// ---------------------------------------------------------------------------

test('Brute force per-IP: 5 PIN salah -> 429 dan kunci 15 menit walau PIN benar; IP lain tidak ikut terkunci', async () => {
  const ctx = createDirectApi();
  const attackerIp = '203.0.113.50';
  const victimIp = '203.0.113.51';

  for (let i = 1; i <= 5; i++) {
    const res = await ctx.handle('/api/auth/login', {
      method: 'POST',
      clientIp: attackerIp,
      body: { pin: '999999', role: 'admin' },
    });
    assert.equal(res.status, 401, `Percobaan ${i} harus 401`);
  }

  const sixth = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: attackerIp,
    body: { pin: '999999', role: 'admin' },
  });
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get('retry-after')) > 0);
  assert.ok(Number(sixth.data.retry_after_sec) > 0);

  // Bahkan PIN yang BENAR tetap ditolak saat IP sedang terkunci
  const correctWhileLocked = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: attackerIp,
    body: { pin: ADMIN_PIN, role: 'admin' },
  });
  assert.equal(correctWhileLocked.status, 429);

  // IP lain tetap bisa login normal
  const otherIp = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: victimIp,
    body: { pin: ADMIN_PIN, role: 'admin' },
  });
  assert.equal(otherIp.status, 200);
  assert.equal(otherIp.data.role, 'admin');

  // Rate limit dihitung per peran (blokir Admin tidak otomatis memblokir PIN Kurir dari IP yang sama setelah lock lain, tapi global terpisah)
  const wrongCourier = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: victimIp,
    body: { pin: '888888', role: 'courier' },
  });
  assert.equal(wrongCourier.status, 401);
});

test('Brute force terdistribusi: 30 PIN salah dari 30 IP berbeda -> 401, percobaan ke-31 dari IP baru -> 429 global', async () => {
  const ctx = createDirectApi();
  for (let i = 1; i <= 30; i++) {
    const res = await ctx.handle('/api/auth/login', {
      method: 'POST',
      clientIp: `198.51.100.${i}`,
      body: { pin: '000000', role: 'admin' },
    });
    assert.equal(res.status, 401, `IP ke-${i} harus 401`);
  }

  const blocked31 = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: '192.0.2.200',
    body: { pin: ADMIN_PIN, role: 'admin' }, // PIN benar pun ikut tertahan di jendela kunci global
  });
  assert.equal(blocked31.status, 429);
  assert.ok(Number(blocked31.headers.get('retry-after')) <= 60);

  // PIN pendek / format aneh tidak menghabiskan derivasi PBKDF2 namun tetap dihitung rate limit
  const weirdPin = await ctx.handle('/api/auth/login', {
    method: 'POST',
    clientIp: '192.0.2.201',
    body: { pin: '<script>alert(1)</script>', role: 'admin' },
  });
  assert.equal(weirdPin.status, 429); // masih dalam lock global dari test di atas
});

// ---------------------------------------------------------------------------
// 5. Sesi, logout & pergantian PIN
// ---------------------------------------------------------------------------

test('Logout mencabut token di server sehingga tidak bisa dipakai ulang', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());

  const token = await ctx.login('admin');
  const okBefore = await ctx.call('/api/orders', { token });
  assert.equal(okBefore.status, 200);

  const out = await ctx.call('/api/auth/logout', { method: 'POST', token });
  assert.equal(out.status, 200);
  assert.equal(out.data.authenticated, false);

  const after = await ctx.call('/api/orders', { token });
  assert.equal(after.status, 401);

  // Token kurir tidak bisa dipakai setelah logout kurir; logout tanpa token tetap 200
  const anonLogout = await ctx.call('/api/auth/logout', { method: 'POST' });
  assert.equal(anonLogout.status, 200);
});

test('Ganti PIN Admin mencabut sesi Admin lain tetapi mempertahankan sesi perangkat yang mengganti', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());

  const deviceA = await ctx.login('admin');
  const deviceB = await ctx.login('admin');
  const courierSession = await ctx.login('courier');

  // PIN baru tidak valid -> ditolak
  const badShort = await ctx.call('/api/auth/pin', {
    method: 'PUT',
    token: deviceA,
    body: { current_pin: ADMIN_PIN, new_pin: '12345', confirm_pin: '12345' },
  });
  assert.equal(badShort.status, 400);

  const wrongCurrent = await ctx.call('/api/auth/pin', {
    method: 'PUT',
    token: deviceA,
    body: { current_pin: '777777', new_pin: '246815', confirm_pin: '246815' },
  });
  assert.equal(wrongCurrent.status, 401);

  const changed = await ctx.call('/api/auth/pin', {
    method: 'PUT',
    token: deviceA,
    body: { current_pin: ADMIN_PIN, new_pin: '246815', confirm_pin: '246815' },
  });
  assert.equal(changed.status, 200);

  // Perangkat A tetap login; perangkat B dicabut; sesi Kurir tidak ikut terganggu
  assert.equal((await ctx.call('/api/orders', { token: deviceA })).status, 200);
  assert.equal((await ctx.call('/api/orders', { token: deviceB })).status, 401);
  assert.equal((await ctx.call('/api/orders', { token: courierSession })).status, 200);

  // PIN lama tidak bisa login lagi, PIN baru bisa
  const oldLogin = await ctx.call('/api/auth/login', { method: 'POST', body: { pin: ADMIN_PIN, role: 'admin' } });
  assert.equal(oldLogin.status, 401);
  const newLogin = await ctx.call('/api/auth/login', { method: 'POST', body: { pin: '246815', role: 'admin' } });
  assert.equal(newLogin.status, 200);

  // Hash tersimpan bukan teks polos dan berformat pbkdf2p
  const row = await ctx.app.db.prepare('SELECT admin_pin_hash FROM store_settings WHERE id = 1').first();
  assert.match(row.admin_pin_hash, /^pbkdf2p\$/);
  assert.ok(!row.admin_pin_hash.includes('246815'));
});

test('Ganti PIN Kurir oleh Admin mencabut semua sesi Kurir tanpa mencabut sesi Admin', async (t) => {
  const ctx = await startTestApp();
  t.after(() => ctx.close());

  const adminToken = await ctx.login('admin');
  const courierA = await ctx.login('courier');
  const courierB = await ctx.login('courier');

  // Tidak boleh PIN Kurir disamakan dengan PIN Admin saat konfirmasi admin benar
  const sameAsAdmin = await ctx.call('/api/auth/courier-pin', {
    method: 'PUT',
    token: adminToken,
    body: { current_admin_pin: ADMIN_PIN, new_courier_pin: ADMIN_PIN, confirm_courier_pin: ADMIN_PIN },
  });
  assert.equal(sameAsAdmin.status, 400);

  const changed = await ctx.call('/api/auth/courier-pin', {
    method: 'PUT',
    token: adminToken,
    body: { current_admin_pin: ADMIN_PIN, new_courier_pin: '135791', confirm_courier_pin: '135791' },
  });
  assert.equal(changed.status, 200);

  assert.equal((await ctx.call('/api/orders', { token: courierA })).status, 401);
  assert.equal((await ctx.call('/api/orders', { token: courierB })).status, 401);
  assert.equal((await ctx.call('/api/orders', { token: adminToken })).status, 200);

  assert.equal(
    (await ctx.call('/api/auth/login', { method: 'POST', body: { pin: COURIER_PIN, role: 'courier' } })).status,
    401
  );
  assert.equal(
    (await ctx.call('/api/auth/login', { method: 'POST', body: { pin: '135791', role: 'courier' } })).status,
    200
  );
});

test('Migrasi hash scrypt lama (4 digit) lokal: login berhasil lalu hash dinaikkan ke PBKDF2+pepper', async () => {
  const sqlite = initDatabase({ dbPath: ':memory:' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hashHex = crypto.scryptSync('1234', salt, 64).toString('hex');
  sqlite
    .prepare('UPDATE store_settings SET admin_pin_hash = ?, courier_pin_hash = ? WHERE id = 1')
    .run(`scrypt$${salt}$${hashHex}`, `scrypt$${salt}$${hashHex}`);

  const db = createNodeD1Adapter(sqlite);
  const api = createApiHandler({
    db,
    env: { AUTH_PEPPER: PEPPER, ALLOWED_ORIGINS: ALLOWED_ORIGIN },
    deps: { localMode: true, legacyVerifyPin: verifyLegacyScryptPin },
  });

  const req = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '1234', role: 'admin' }),
  });
  const res = await api.handle(req, { clientIp: '127.0.0.1' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.role, 'admin');

  const row = sqlite.prepare('SELECT admin_pin_hash FROM store_settings WHERE id = 1').get();
  assert.match(row.admin_pin_hash, /^pbkdf2p\$/);
  sqlite.close();
});

// ---------------------------------------------------------------------------
// 6. Sinkronisasi versi & event
// ---------------------------------------------------------------------------

test('/api/sync: versi, unchanged hemat data, origin_client_id, event minim PII & pagination has_more', async (t) => {
  const ctx = await startTestApp({ seed: false });
  t.after(() => ctx.close());
  const adminToken = await ctx.login('admin');
  const courierToken = await ctx.login('courier');

  // Sinkron awal tanpa cursor event -> state penuh, tanpa memutar event lama
  const initSync = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-Force-Refresh': '1' },
  });
  assert.equal(initSync.status, 200);
  assert.equal(initSync.data.unchanged, false);
  assert.deepEqual(initSync.data.events, []);
  assert.equal(initSync.data.has_more, false);
  const v0 = initSync.data.version;
  const e0 = initSync.data.last_event_id;

  // Poll tidak berubah -> unchanged:true tanpa daftar pesanan/nama pelanggan
  const unchanged = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-State-Version': String(v0), 'X-Last-Event-Id': String(e0) },
  });
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.data.unchanged, true);
  assert.equal(unchanged.data.active, undefined);
  assert.ok(unchanged.raw.length < 150, `Respons unchanged harus kecil, dapat ${unchanged.raw.length} byte`);

  // Admin membuat pesanan dengan X-Client-Id perangkatnya
  const created = await ctx.call('/api/orders', {
    method: 'POST',
    token: adminToken,
    headers: { 'X-Client-Id': 'admin-laptop-tab' },
    body: {
      customer_name: 'Pelanggan Rahasia',
      customer_phone: '081299998888',
      address: 'Jl. Rahasia No. 77, Jakarta',
      total_amount: 55000,
      payment_status: 'BELUM_LUNAS',
      lat: -6.26,
      lng: 106.815,
      items_summary: '2x Nasi Goreng',
    },
  });
  assert.equal(created.status, 201);
  const orderId = created.data.order.id;

  // Kurir menarik sinkron dengan cursor lama -> menerima event order:created
  const s1 = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-State-Version': String(v0), 'X-Last-Event-Id': String(e0) },
  });
  assert.equal(s1.status, 200);
  assert.equal(s1.data.unchanged, false);
  assert.ok(s1.data.version > v0);
  assert.equal(s1.data.has_more, false);
  const createdEv = s1.data.events.find((ev) => ev.type === 'order:created');
  assert.ok(createdEv, 'Harus ada event order:created');
  assert.equal(createdEv.origin_client_id, 'admin-laptop-tab');
  assert.equal(createdEv.order.order_code, created.data.order.order_code);
  // Payload event tidak membawa no HP atau alamat (PII minimal di tabel event)
  assert.equal(createdEv.order.customer_phone, undefined);
  assert.equal(createdEv.order.address, undefined);

  // Admin ubah pembayaran jadi LUNAS -> event order:updated membawa changed_fields & previous_payment_status
  const upd = await ctx.call(`/api/orders/${orderId}`, {
    method: 'PATCH',
    token: adminToken,
    headers: { 'X-Client-Id': 'admin-laptop-tab' },
    body: { payment_status: 'LUNAS' },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.order.payment_status, 'LUNAS');

  // Kurir complete -> event order:completed dengan origin_client_id milik HP Kurir
  const done = await ctx.call(`/api/orders/${orderId}/complete`, {
    method: 'PATCH',
    token: courierToken,
    headers: { 'X-Client-Id': 'kurir-hp-a' },
  });
  assert.equal(done.status, 200);

  // Hapus pesanan oleh Admin -> event order:deleted
  const del = await ctx.call(`/api/orders/${orderId}`, { method: 'DELETE', token: adminToken });
  assert.equal(del.status, 200);

  const s2 = await ctx.call('/api/sync', {
    token: adminToken,
    headers: { 'X-State-Version': String(s1.data.version), 'X-Last-Event-Id': String(s1.data.last_event_id) },
  });
  const types = s2.data.events.map((e) => e.type);
  assert.deepEqual(types, ['order:updated', 'order:completed', 'order:deleted']);
  const updEv = s2.data.events[0];
  assert.ok(updEv.changed_fields.includes('payment_status'));
  assert.equal(updEv.previous_payment_status, 'BELUM_LUNAS');
  assert.equal(s2.data.events[1].origin_client_id, 'kurir-hp-a');
  assert.equal(s2.data.events[2].order_code, created.data.order.order_code);

  // Simulasi >200 event tertunda -> has_more true, version=-1, dan bisa dikejar dengan poll lanjutan
  const metaBefore = await ctx.app.db.prepare('SELECT last_event_id, state_version FROM app_meta WHERE id = 1').first();
  const startId = Number(metaBefore.last_event_id);
  const stmts = [];
  for (let i = 1; i <= 205; i++) {
    stmts.push(
      ctx.app.db
        .prepare('INSERT INTO sync_events (id, type, payload_json, created_at) VALUES (?, ?, ?, ?)')
        .bind(startId + i, 'order:deleted', JSON.stringify({ order_code: `KAS-X${i}` }), new Date().toISOString())
    );
  }
  stmts.push(ctx.app.db.prepare('UPDATE app_meta SET last_event_id = last_event_id + 205, state_version = state_version + 205 WHERE id = 1'));
  await ctx.app.db.batch(stmts);

  const page1 = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-State-Version': String(s2.data.version), 'X-Last-Event-Id': String(startId) },
  });
  assert.equal(page1.status, 200);
  assert.equal(page1.data.has_more, true);
  assert.equal(page1.data.version, -1);
  assert.equal(page1.data.events.length, 200);
  assert.equal(page1.data.last_event_id, startId + 200);

  const page2 = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-State-Version': '-1', 'X-Last-Event-Id': String(page1.data.last_event_id) },
  });
  assert.equal(page2.status, 200);
  assert.equal(page2.data.has_more, false);
  assert.equal(page2.data.events.length, 5);
  assert.equal(page2.data.version, page2.data.current_version);
});

test('PUT /api/store oleh Admin memperbarui titik toko & menaikkan versi; payload kurir tidak diubah sembarangan', async (t) => {
  const ctx = await startTestApp({ seed: false });
  t.after(() => ctx.close());
  const adminToken = await ctx.login('admin');

  const updated = await ctx.call('/api/store', {
    method: 'PUT',
    token: adminToken,
    headers: { 'X-Client-Id': 'admin-store' },
    body: { store_name: 'KAS Food Cabang Utama', store_address: 'Jl. Kemang Raya No. 99', lat: -6.27, lng: 106.82 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.store_name, 'KAS Food Cabang Utama');
  assert.equal(updated.data.lat, -6.27);

  const courierToken = await ctx.login('courier');
  const s = await ctx.call('/api/sync', {
    token: courierToken,
    headers: { 'X-Last-Event-Id': '0', 'X-Force-Refresh': '1' },
  });
  assert.equal(s.data.store.store_name, 'KAS Food Cabang Utama');
  assert.ok(s.data.events.some((e) => e.type === 'store:updated' && e.origin_client_id === 'admin-store'));
});

// ---------------------------------------------------------------------------
// 7. Keamanan HTTP statis & header
// ---------------------------------------------------------------------------

test('Server lokal mengirim header CSP/anti-clickjacking & menyajikan aset self-hosted (tanpa CDN/unpkg)', async (t) => {
  const ctx = await startTestApp({ seed: false });
  t.after(() => ctx.close());

  const home = await ctx.call('/');
  assert.equal(home.status, 200);
  const csp = home.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /img-src [^;]*https:\/\/tile\.openstreetmap\.org/);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(home.raw, /http-equiv="Content-Security-Policy"/);
  // OSM mewajibkan header Referer pada tile; kebijakan ini hanya mengirim origin (tanpa path/hash).
  assert.match(home.raw, /name="referrer" content="strict-origin-when-cross-origin"/);
  assert.equal(home.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.match(home.raw, /\.\/vendor\/fonts\/fonts\.css/);
  assert.match(home.raw, /\.\/js\/app\.js/);
  assert.doesNotMatch(home.raw, /fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|jsdelivr/);

  for (const asset of [
    '/vendor/leaflet/leaflet.js',
    '/vendor/leaflet/leaflet.css',
    '/vendor/fonts/fonts.css',
    '/js/config.js',
    '/manifest.webmanifest',
  ]) {
    const r = await ctx.call(asset);
    assert.equal(r.status, 200, `Aset ${asset} harus tersedia lokal`);
  }

  const mapLoader = await ctx.call('/js/map-loader.js');
  assert.doesNotMatch(mapLoader.raw, /unpkg\.com/);
  assert.match(mapLoader.raw, /\.\.\/vendor\/leaflet\/leaflet\.js/);

  // Path traversal tidak membocorkan file di luar public/
  const traversal = await ctx.call('/%2e%2e%2fpackage.json');
  assert.ok([403, 404].includes(traversal.status));
  assert.ok(!String(traversal.raw).includes('wrangler'));
});

// ---------------------------------------------------------------------------
// 8. Modul frontend public/js/api.js — isolasi token per peran
// ---------------------------------------------------------------------------

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

test('public/js/api.js: token Admin & Kurir disimpan terpisah, fallback & pembersihan 401 akurat, tanpa cookie', async () => {
  const adminToken = 'a'.repeat(64);
  const courierToken = 'b'.repeat(64);

  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();
  globalThis.window = { __KAS_API_BASE_URL__: 'https://kas-food-api.example.workers.dev' };

  const fetchCalls = [];
  const fetchQueue = [];
  globalThis.fetch = async (url, config) => {
    fetchCalls.push({ url, config });
    const next = fetchQueue.shift() || { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const mod = await import(`../public/js/api.js?isolated=${Date.now()}`);
    const { api, tokenStore } = mod;

    assert.equal(tokenStore.hasAnyValidToken(), false);

    // Login Admin
    fetchQueue.push({
      status: 200,
      body: { ok: true, role: 'admin', token: adminToken, expires_at: new Date(Date.now() + 3600_000).toISOString() },
    });
    await api.login(ADMIN_PIN, 'admin');
    assert.equal(tokenStore.getOwnToken('admin'), adminToken);
    assert.equal(tokenStore.getOwnToken('courier'), '');
    assert.ok(globalThis.localStorage.getItem('kas_food_token_admin'));

    // Belum ada token Kurir -> request Kurir memakai fallback token Admin
    await api.getOrders();
    let lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.url, 'https://kas-food-api.example.workers.dev/api/orders');
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${adminToken}`);
    assert.equal(lastCall.config.credentials, 'omit');
    assert.ok(!('Cookie' in lastCall.config.headers));

    // Login Kurir -> token Kurir tersimpan terpisah, token Admin tetap utuh
    fetchQueue.push({
      status: 200,
      body: { ok: true, role: 'courier', token: courierToken, expires_at: new Date(Date.now() + 3600_000).toISOString() },
    });
    await api.login(COURIER_PIN, 'courier');
    assert.equal(tokenStore.getOwnToken('admin'), adminToken);
    assert.equal(tokenStore.getOwnToken('courier'), courierToken);

    // Mutasi Admin hanya pakai token Admin; pengambilan Kurir pakai token Kurir
    await api.createOrder({ customer_name: 'Tes', address: 'Jl. Tes 1', total_amount: 10000 });
    lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${adminToken}`);
    assert.equal(lastCall.config.headers['X-Client-Id'], api.getClientId());

    await api.getOrders();
    lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${courierToken}`);

    // Sync tab Admin memakai token Admin agar server menyertakan posisi live Kurir;
    // sync tab Kurir tetap memakai token Kurir.
    await api.sync({ role: 'admin', forceRefresh: true });
    lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.url, 'https://kas-food-api.example.workers.dev/api/sync');
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${adminToken}`);
    assert.equal(lastCall.config.headers['X-Force-Refresh'], '1');

    await api.sync({ role: 'courier' });
    lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${courierToken}`);

    // 401 pada token Kurir menghapus token Kurir saja, token Admin tetap ada
    fetchQueue.push({ status: 401, body: { error: 'Sesi tidak valid' } });
    await assert.rejects(() => api.completeOrder(5), /Sesi tidak valid/);
    assert.equal(tokenStore.getOwnToken('courier'), '');
    assert.equal(tokenStore.getOwnToken('admin'), adminToken);

    // Fallback kembali ke token Admin setelah token Kurir dibersihkan
    await api.getOrders();
    lastCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(lastCall.config.headers.Authorization, `Bearer ${adminToken}`);

    // 401 pada token Admin menghapus token Admin saja
    fetchQueue.push({ status: 401, body: { error: 'Sesi tidak valid' } });
    await assert.rejects(() => api.updateOrder(5, { payment_status: 'LUNAS' }));
    assert.equal(tokenStore.getOwnToken('admin'), '');

    // Logout membersihkan token lokal walau server merespons error jaringan
    fetchQueue.push({ status: 500, body: { error: 'Server error' } });
    await api.logout('courier');
    assert.equal(tokenStore.hasAnyValidToken(), false);

    // Token kedaluwarsa otomatis dianggap tidak ada
    globalThis.localStorage.setItem(
      'kas_food_token_admin',
      JSON.stringify({ token: adminToken, expiresAt: Date.now() - 1000 })
    );
    assert.equal(tokenStore.getOwnToken('admin'), '');
    assert.equal(globalThis.localStorage.getItem('kas_food_token_admin'), null);
  } finally {
    delete globalThis.window;
    delete globalThis.localStorage;
    delete globalThis.sessionStorage;
  }
});
