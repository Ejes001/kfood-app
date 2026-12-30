import assert from 'node:assert/strict';
import test from 'node:test';
import workerDefault from '../worker/index.js';
import { createNodeD1Adapter } from '../server/d1-adapter.js';
import { initDatabase } from '../server/db.js';

const ctx = {
  waitUntil(promise) {
    return Promise.resolve(promise).catch(() => {});
  },
};

function makeReq(path, { method = 'GET', token, body, origin = 'https://toko.github.io' } = {}) {
  const headers = { Origin: origin, 'CF-Connecting-IP': '203.0.113.50' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request(`https://kas-food-api.example-sub.workers.dev${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test('Worker entry: init kosong sebelum secret tidak mengunci cache; env baru dengan secret langsung aktif tanpa restart isolate', async () => {
  const sqliteDb = initDatabase({ dbPath: ':memory:' });
  // Sama seperti workerd pada isolate hangat: objek binding DB bisa dipakai ulang antar-request.
  const sharedDbBinding = createNodeD1Adapter(sqliteDb);
  const baseEnv = {
    DB: sharedDbBinding,
    ALLOWED_ORIGINS: 'https://toko.github.io',
    SEED_DEMO: '0',
  };

  try {
    // 1) Request pertama sebelum secret di-upload: pepper belum ada -> 503, init sempat membaca DB tanpa PIN.
    const r1 = await workerDefault.fetch(makeReq('/api/health'), { ...baseEnv }, ctx);
    assert.equal(r1.status, 503);

    // 2) Secret sudah di-upload (objek env baru, objek binding DB persis sama): harus langsung 200 & inisialisasi PIN.
    const pepper = 'pepper-rahasia-produksi-0123456789abcdef';
    const envWithSecrets = {
      ...baseEnv,
      AUTH_PEPPER: pepper,
      ADMIN_PIN: '582940',
      COURIER_PIN: '731508',
    };
    const r2 = await workerDefault.fetch(makeReq('/api/health'), envWithSecrets, ctx);
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).ok, true);

    const st2 = await workerDefault.fetch(makeReq('/api/auth/status'), envWithSecrets, ctx);
    assert.equal(st2.status, 200);
    const st2Json = await st2.json();
    assert.equal(st2Json.pin_configured, true);
    assert.equal(st2Json.courier_pin_configured, true);

    // 3) Login Admin dengan PIN dari secret berhasil -> hash dibuat dengan pepper dari env terbaru (bukan closure env lama).
    const loginA = await workerDefault.fetch(
      makeReq('/api/auth/login', { method: 'POST', body: { pin: '582940', role: 'admin' } }),
      envWithSecrets,
      ctx
    );
    assert.equal(loginA.status, 200);
    const adminTok = (await loginA.json()).token;
    assert.ok(adminTok);

    // 4) Request berikutnya memakai objek env baru lagi (tanpa secret ADMIN_PIN karena hash sudah tersimpan di DB).
    const envLater = { ...baseEnv, AUTH_PEPPER: pepper };
    const storeRes = await workerDefault.fetch(makeReq('/api/store', { token: adminTok }), envLater, ctx);
    assert.equal(storeRes.status, 200);
    const storeJson = await storeRes.json();
    const storeObj = storeJson.store || storeJson;
    assert.equal(storeObj.admin_pin_hash, undefined);
    assert.equal(storeObj.courier_pin_hash, undefined);

    const loginC = await workerDefault.fetch(
      makeReq('/api/auth/login', { method: 'POST', body: { pin: '731508', role: 'courier' } }),
      envLater,
      ctx
    );
    assert.equal(loginC.status, 200);

    // 5) Anon tetap 401 dan tidak ada data contoh yang ikut ter-seed.
    const anonOrders = await workerDefault.fetch(makeReq('/api/orders'), envLater, ctx);
    assert.equal(anonOrders.status, 401);
    const rowCount = sqliteDb.prepare('SELECT COUNT(*) AS c FROM orders').get();
    assert.equal(Number(rowCount.c), 0);
  } finally {
    sqliteDb.close();
  }
});
