import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createPendingCompleteQueue, STORAGE_KEY } from '../public/js/offline-queue.js';
import { createDeviceAssist } from '../public/js/device-assist.js';
import {
  buildNextStopMapsUrl,
  buildTelephoneUrl,
  buildWhatsAppMessage,
  buildWhatsAppUrl,
  WA_TEMPLATES,
} from '../public/js/utils.js';
import { api } from '../public/js/api.js';
import { createCourierView } from '../public/js/courier.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map),
  };
}

test('antrean offline menyimpan hanya ID/kode/waktu/error — tanpa data pelanggan', () => {
  const storage = makeMemoryStorage();
  const queue = createPendingCompleteQueue(storage);

  const added = queue.add({ id: 17, order_code: 'KAS-017' });
  assert.equal(added.id, 17);
  queue.update(17, { attempts: 2, lastError: 'Tidak dapat terhubung ke server.' });
  queue.add({ id: 17, order_code: 'KAS-017' }); // duplikat tidak menjadi 2 entri

  const raw = storage.getItem(STORAGE_KEY);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.length, 1);
  assert.deepEqual(Object.keys(parsed[0]).sort(), ['attempts', 'id', 'lastError', 'order_code', 'queuedAt']);
  assert.equal(parsed[0].attempts, 2);
  assert.ok(!/customer|phone|alamat|LUNAS|BELUM LUNAS/i.test(raw));

  assert.equal(queue.has(17), true);
  assert.equal(queue.remove(17), true);
  assert.equal(queue.has(17), false);
  assert.equal(queue.add({ id: 'bukan-angka' }), null);
});

test('antrean offline pulih dari data rusak, storage gagal, dan batas panjang error', () => {
  const broken = makeMemoryStorage({ [STORAGE_KEY]: '{tidak-valid-json' });
  const queue1 = createPendingCompleteQueue(broken);
  assert.deepEqual(queue1.list(), []);
  assert.equal(broken.getItem(STORAGE_KEY), null);

  const blocked = {
    getItem() { throw new Error('storage diblokir'); },
    setItem() { throw new Error('storage diblokir'); },
    removeItem() { throw new Error('storage diblokir'); },
  };
  const queue2 = createPendingCompleteQueue(blocked);
  assert.doesNotThrow(() => queue2.add({ id: 5, order_code: 'KAS-005' }));
  assert.deepEqual(queue2.list(), []);

  const storage = makeMemoryStorage();
  const queue3 = createPendingCompleteQueue(storage);
  queue3.add({ id: 9, order_code: 'KAS-009' });
  queue3.update(9, { lastError: 'x'.repeat(500) });
  assert.ok(queue3.list()[0].lastError.length <= 120);
});

test('deviceAssist Wake Lock menghormati preferensi, visibilitas, dan getar', async () => {
  const storage = makeMemoryStorage();
  let requests = 0;
  let released = 0;
  let sentinels = [];
  const wakeLockApi = {
    async request(type) {
      assert.equal(type, 'screen');
      requests += 1;
      const listeners = {};
      const sentinel = {
        release() {
          released += 1;
          listeners.release?.();
        },
        addEventListener(name, fn) { listeners[name] = fn; },
      };
      sentinels.push(sentinel);
      return sentinel;
    },
  };
  const vibrations = [];
  const assist = createDeviceAssist({
    storage,
    wakeLockApi,
    vibrateFn: (pattern) => { vibrations.push(pattern); return true; },
  });

  assert.equal(assist.isSupported(), true);
  assert.equal(assist.isEnabled(), true);
  assert.equal(await assist.syncWakeLock(false), false);
  assert.equal(requests, 0);

  assert.equal(await assist.syncWakeLock(true), true);
  assert.equal(requests, 1);
  assert.equal(await assist.syncWakeLock(true), true); // tidak meminta dua kali
  assert.equal(requests, 1);

  assist.setWakeLockEnabled(false);
  assert.equal(released, 1);
  assert.equal(await assist.syncWakeLock(true), false);
  assert.equal(requests, 1);
  assert.equal(storage.getItem('kas_food_wake_lock_enabled'), '0');

  const assist2 = createDeviceAssist({ storage, wakeLockApi, vibrateFn: () => true });
  assert.equal(assist2.isEnabled(), false);
  assert.equal(assist2.vibrate([150, 80, 150]), true);
  assert.equal(assist.vibrate([40]), true);
  assert.deepEqual(vibrations, [[40]]);

  const noVibrate = createDeviceAssist({ storage: makeMemoryStorage(), wakeLockApi: null, vibrateFn: null });
  assert.equal(noVibrate.isSupported(), false);
  assert.equal(noVibrate.vibrate([40]), false);
  void sentinels;
});

test('utilitas navigasi Kurir: arah stop berikutnya, telepon, dan 3 template WA', () => {
  const next = { lat: 1.011747, lng: 103.387973 };
  const nextUrl = buildNextStopMapsUrl(next);
  assert.ok(nextUrl.startsWith('https://www.google.com/maps/dir/?api=1&'));
  assert.ok(nextUrl.includes('destination=1.011747%2C103.387973'));
  assert.ok(!nextUrl.includes('origin=')); // memakai GPS HP kurir
  assert.equal(buildNextStopMapsUrl({ address: 'Tanpa titik' }), null);

  assert.equal(buildTelephoneUrl('0812-3456-7890'), 'tel:+6281234567890');
  assert.equal(buildTelephoneUrl('+62 812 3456 7890'), 'tel:+6281234567890');
  assert.equal(buildTelephoneUrl('123'), null);

  const order = {
    customer_name: 'Budi',
    order_code: 'KAS-012',
    payment_status: 'BELUM_LUNAS',
    total_amount: 64000,
    customer_phone: '081234567890',
  };
  assert.deepEqual(WA_TEMPLATES.map((t) => t.id), ['on_the_way', 'arrived', 'cod']);
  assert.match(buildWhatsAppMessage('Budi', 'KAS-012', 'on_the_way'), /sedang kami antar/);
  assert.match(buildWhatsAppMessage('Budi', 'KAS-012', 'arrived'), /sudah tiba di lokasi/);
  assert.match(buildWhatsAppMessage('Budi', 'KAS-012', 'cod', order), /Rp 64\.000 \(COD\)/);
  assert.match(buildWhatsAppMessage('Budi', 'KAS-012', 'cod', { ...order, payment_status: 'LUNAS' }), /sudah lunas/);

  const url = buildWhatsAppUrl(order.customer_phone, order.customer_name, order.order_code, 'arrived', order);
  assert.ok(url.startsWith('https://wa.me/6281234567890?text='));
  assert.match(decodeURIComponent(url.split('?text=')[1]), /sudah tiba di lokasi/);
});

test('Service Worker hanya meng-cache shell statis dan tidak pernah menyimpan API', () => {
  const sw = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /url\.pathname\.includes\('\/api\/'\)/);
  assert.match(sw, /request\.headers\.has\('Authorization'\)/);
  assert.doesNotMatch(sw, /cache\.put\([^)]*\/api/);

  const precacheBlock = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/)?.[1] || '';
  const listed = new Set([...precacheBlock.matchAll(/'(\.\/[^']+)'/g)].map((m) => m[1].replace(/^\.\//, '')));
  for (const file of readdirSync(join(ROOT, 'public', 'js'))) {
    assert.ok(listed.has(`js/${file}`), `Aset js/${file} belum masuk SHELL_ASSETS di sw.js`);
  }
  for (const required of ['index.html', 'styles.css', 'sw.js']) {
    if (required !== 'sw.js') assert.ok(listed.has(required), `${required} belum masuk SHELL_ASSETS`);
  }
});

test('alur Kurir: gagal karena sinyal masuk antrean, lalu terkirim ulang saat sinyal balik', async () => {
  const state = {
    store: { store_name: 'KAS Food', store_address: 'Toko', lat: 1.01, lng: 103.38 },
    active: [
      {
        id: 11, order_code: 'KAS-011', customer_name: 'Siti', customer_phone: '081234567891',
        address: 'Alamat A', items_summary: 'Nasi', payment_status: 'BELUM_LUNAS',
        total_amount: 55000, lat: 1.0117, lng: 103.3879, route_order: 1,
        leg_km: 0.4, cumulative_km: 0.4,
      },
      {
        id: 12, order_code: 'KAS-012', customer_name: 'Budi', customer_phone: '081234567892',
        address: 'Alamat B', items_summary: 'Ayam', payment_status: 'LUNAS',
        total_amount: 72000, lat: 1.0127, lng: 103.3889, route_order: 2,
        leg_km: 0.3, cumulative_km: 0.7,
      },
    ],
    completed: [],
    summary: { active_count: 2, active_cod_amount: 55000 },
    total_route_km: 0.7,
    total_route_min: 4,
    distance_source: 'road',
  };

  const listeners = {};
  const container = {
    classList: { contains: (c) => c === 'hidden' ? false : false },
    innerHTML: '',
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector: () => null,
  };
  const queue = createPendingCompleteQueue(makeMemoryStorage());
  const assistCalls = [];
  const assist = {
    isSupported: () => true,
    isEnabled: () => true,
    setWakeLockEnabled(v) { assistCalls.push(['pref', v]); },
    syncWakeLock(v) { assistCalls.push(['sync', v]); },
    vibrate(p) { assistCalls.push(['vibrate', p]); },
  };
  const toasts = [];
  let refreshCount = 0;

  globalThis.window = { addEventListener() {} };
  globalThis.HTMLFormElement = class {};
  globalThis.HTMLDetailsElement = class {};
  globalThis.requestAnimationFrame = (fn) => fn();

  const origComplete = api.completeOrder;
  const origAuthStatus = api.getAuthStatus;
  const origLogout = api.logout;
  let completeCalls = 0;
  let simulateOffline = true;
  api.getAuthStatus = async () => ({ authenticated: true, courier_pin_configured: true });
  api.logout = async () => ({ ok: true });
  api.completeOrder = async () => {
    completeCalls += 1;
    if (simulateOffline) {
      const err = new Error('Tidak dapat terhubung ke server. Periksa koneksi internet atau jaringan Anda.');
      err.status = 0;
      throw err;
    }
    return { already_completed: false, order: { ...state.active[0], delivered_at: new Date().toISOString() } };
  };

  try {
    const view = createCourierView({
      container,
      getState: () => state,
      refreshData: async () => { refreshCount += 1; },
      showToast: (msg) => toasts.push(msg),
      notifier: null,
      onAuthChange: () => {},
      queue,
      assist,
    });

    await view.recheckAuth();
    assert.equal(view.isAuthenticated(), true);
    assert.match(container.innerHTML, /Lanjut ke #2/);
    assert.match(container.innerHTML, /href="tel:\+6281234567891"/);
    assert.match(container.innerHTML, /Template WA Cepat/);
    assert.match(container.innerHTML, /Layar Menyala: Aktif/);
    assert.ok(assistCalls.some(([k, v]) => k === 'sync' && v === true));

    // Simulasi tombol "Lanjut ke #2": menyorot kartu berikutnya & getar tanpa memblokir tautan Maps.
    const nextClick = {
      target: { closest: (sel) => sel === '[data-action]' ? { dataset: { action: 'next-stop', nextId: '12' } } : null },
    };
    await listeners.click(nextClick);
    assert.ok(assistCalls.some(([k, v]) => k === 'vibrate' && Array.isArray(v)));

    // Konfirmasi selesai saat sinyal putus -> masuk antrean, bukan hilang.
    listeners.click({ target: { closest: (sel) => sel === '[data-action]' ? { dataset: { action: 'ask-complete', id: '11' } } : null } });
    await listeners.click({ target: { closest: (sel) => sel === '[data-action]' ? { dataset: { action: 'confirm-complete', id: '11' } } : null } });
    assert.equal(completeCalls, 1);
    assert.equal(queue.has(11), true);
    assert.match(container.innerHTML, /1 pesanan menunggu terkirim/);
    assert.match(container.innerHTML, /Menunggu sinkron/);
    assert.ok(toasts.some((t) => /disimpan di antrean/.test(t)));

    // Sinyal balik -> flush otomatis mengirim ulang & membersihkan antrean.
    simulateOffline = false;
    const flushed = await view.flushPending();
    assert.equal(flushed, 1);
    assert.equal(completeCalls, 2);
    assert.equal(queue.has(11), false);
    assert.equal(refreshCount, 1);
    assert.ok(toasts.some((t) => /berhasil dicatat di server/.test(t)));
    assert.doesNotMatch(container.innerHTML, /pesanan menunggu terkirim/);
  } finally {
    api.completeOrder = origComplete;
    api.getAuthStatus = origAuthStatus;
    api.logout = origLogout;
    delete globalThis.window;
    delete globalThis.HTMLFormElement;
    delete globalThis.HTMLDetailsElement;
    delete globalThis.requestAnimationFrame;
  }
});

test('label Posisi Live jujur mengikuti status pelacak, antrean, dan sub-tab', async () => {
  const state = {
    store: { store_name: 'KAS Food', store_address: 'Toko', lat: 1.01, lng: 103.38 },
    active: [
      {
        id: 11, order_code: 'KAS-011', customer_name: 'Siti', customer_phone: '081234567891',
        address: 'Alamat A', items_summary: 'Nasi', payment_status: 'BELUM_LUNAS',
        total_amount: 55000, lat: 1.0117, lng: 103.3879, route_order: 1,
        leg_km: 0.4, cumulative_km: 0.4,
      },
    ],
    completed: [],
    summary: { active_count: 1, active_cod_amount: 55000 },
    total_route_km: 0.4,
    total_route_min: 2,
    distance_source: 'road',
  };

  const listeners = {};
  const container = {
    classList: { contains: () => false },
    innerHTML: '',
    addEventListener(type, fn) { listeners[type] = fn; },
    querySelector: () => null,
  };
  const live = {
    enabled: true,
    status: 'waiting',
    isSupported: () => true,
    isEnabled() { return this.enabled; },
    getStatus() { return this.status; },
    sync() {},
    stop() {},
    setEnabled(v) { this.enabled = Boolean(v); return this.enabled; },
    resetSentState() {},
  };
  const assist = {
    isSupported: () => true,
    isEnabled: () => true,
    setWakeLockEnabled() {},
    syncWakeLock() {},
    vibrate() {},
  };
  const queue = createPendingCompleteQueue(makeMemoryStorage());

  globalThis.window = { addEventListener() {} };
  globalThis.HTMLFormElement = class {};
  globalThis.HTMLDetailsElement = class {};
  globalThis.requestAnimationFrame = (fn) => fn();
  const origAuthStatus = api.getAuthStatus;
  api.getAuthStatus = async () => ({ authenticated: true, courier_pin_configured: true });

  try {
    const view = createCourierView({
      container,
      getState: () => state,
      refreshData: async () => {},
      showToast: () => {},
      notifier: null,
      onAuthChange: () => {},
      queue,
      assist,
      liveTracker: live,
    });
    await view.recheckAuth();

    assert.match(container.innerHTML, /Posisi Live: Menunggu GPS/);

    live.status = 'active';
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Mengirim/);

    live.status = 'error';
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Gagal Kirim/);

    live.status = 'idle';
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Siaga/);

    live.status = 'denied';
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Izin Ditolak/);

    live.status = 'idle';
    live.enabled = false;
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Mati/);

    live.enabled = true;
    live.status = 'active';
    state.active = [];
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Menunggu Pesanan/);

    state.active = [{
      id: 11, order_code: 'KAS-011', customer_name: 'Siti', customer_phone: '081234567891',
      address: 'Alamat A', items_summary: 'Nasi', payment_status: 'BELUM_LUNAS',
      total_amount: 55000, lat: 1.0117, lng: 103.3879, route_order: 1,
      leg_km: 0.4, cumulative_km: 0.4,
    }];
    view.render();
    assert.match(container.innerHTML, /Posisi Live: Mengirim/);

    await listeners.click({
      target: {
        closest: (sel) => (sel === '[data-subtab]' ? { dataset: { subtab: 'completed' } } : null),
      },
    });
    assert.match(container.innerHTML, /Posisi Live: Menunggu Antrean/);
  } finally {
    api.getAuthStatus = origAuthStatus;
    delete globalThis.window;
    delete globalThis.HTMLFormElement;
    delete globalThis.HTMLDetailsElement;
    delete globalThis.requestAnimationFrame;
  }
});
