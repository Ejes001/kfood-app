import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  createCourierLiveTracker,
  shouldSendLiveUpdate,
  LIVE_PREF_KEY,
} from '../public/js/courier-live.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makeGeolocation() {
  let lastSuccess = null;
  let lastError = null;
  let watchOptions = null;
  let cleared = 0;
  return {
    watchPosition(ok, err, options) {
      lastSuccess = ok;
      lastError = err;
      watchOptions = options;
      return 1;
    },
    clearWatch() { cleared += 1; },
    // Bentuk callback sesuai W3C Geolocation API: coords.latitude / coords.longitude.
    emit(lat, lng, accuracy = 25) {
      lastSuccess?.({
        coords: { latitude: lat, longitude: lng, accuracy },
      });
    },
    emitRaw(position) { lastSuccess?.(position); },
    fail(code) { lastError?.({ code }); },
    getWatchOptions: () => watchOptions,
    getCleared: () => cleared,
  };
}

function makeTimers() {
  let nextId = 1;
  const intervals = new Map();
  return {
    setIntervalFn(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn(id) { intervals.delete(id); },
    tick() {
      for (const { fn } of [...intervals.values()]) fn();
    },
    count: () => intervals.size,
  };
}

test('filter pengiriman posisi: hemat kuota saat diam, tetap keep-alive berkala', () => {
  const base = { now: 100_000, lat: 1.0117, lng: 103.3879 };
  assert.equal(shouldSendLiveUpdate({ ...base, lastSentAt: null }), true);
  assert.equal(shouldSendLiveUpdate({ ...base, lastSentAt: 95_000, lastLat: 1.0117, lastLng: 103.3879 }), false);
  assert.equal(shouldSendLiveUpdate({ ...base, now: 115_000, lastSentAt: 100_000, lastLat: 1.0117, lastLng: 103.3879 }), false); // diam < 12 m
  assert.equal(shouldSendLiveUpdate({ ...base, now: 115_000, lastSentAt: 100_000, lastLat: 1.0100, lastLng: 103.3879 }), true); // pindah ~190 m
  assert.equal(shouldSendLiveUpdate({ ...base, now: 146_000, lastSentAt: 100_000, lastLat: 1.0117, lastLng: 103.3879 }), true); // keep-alive 45 dtk
});

test('tracker live aktif hanya saat tab/antrean aktif, berhenti saat disembunyikan', async () => {
  const storage = makeMemoryStorage();
  const geo = makeGeolocation();
  const timers = makeTimers();
  const sent = [];
  const statuses = [];
  let active = true;
  let now = 1_000_000;
  const originalDocument = globalThis.document;

  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { if (type === 'visibilitychange') this._onVisibility = fn; },
  };

  try {
    const tracker = createCourierLiveTracker({
      send: async (payload) => sent.push(payload),
      clearRemote: async () => {},
      isActive: () => active,
      onStatusChange: (s) => statuses.push(s),
      storage,
      geolocationApi: geo,
      nowFn: () => now,
      ...timers,
    });

    assert.equal(tracker.isSupported(), true);
    assert.equal(tracker.isEnabled(), true);

    tracker.sync();
    assert.equal(geo.getWatchOptions().enableHighAccuracy, false);
    assert.equal(timers.count(), 1);
    geo.emit(1.0117, 103.3879, 30);
    await flushMicrotasks();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { lat: 1.0117, lng: 103.3879, accuracy_m: 30 });
    assert.equal(tracker.getStatus(), 'active');

    // Posisi diam < 12 dtk tidak mengirim ulang
    now += 5_000;
    geo.emit(1.011701, 103.387901, 30);
    await flushMicrotasks();
    assert.equal(sent.length, 1);

    // Tab tersembunyi -> watch & timer dilepas
    globalThis.document.visibilityState = 'hidden';
    globalThis.document._onVisibility();
    assert.equal(geo.getCleared(), 1);
    assert.equal(timers.count(), 0);
    assert.equal(tracker.getStatus(), 'idle');

    globalThis.document.visibilityState = 'visible';
    globalThis.document._onVisibility();
    assert.equal(tracker.getStatus(), 'waiting');
    assert.equal(timers.count(), 1);

    // Izin lokasi ditolak -> berhenti & status denied
    geo.fail(1);
    assert.equal(tracker.getStatus(), 'denied');
    assert.equal(statuses.at(-1), 'denied');
    assert.equal(timers.count(), 0);

    // Opt-out -> preferensi tersimpan & remote dibersihkan
    let clearedRemote = 0;
    const timers2 = makeTimers();
    const tracker2 = createCourierLiveTracker({
      send: async () => {},
      clearRemote: async () => { clearedRemote += 1; },
      isActive: () => active,
      storage,
      geolocationApi: makeGeolocation(),
      ...timers2,
    });
    assert.equal(tracker2.setEnabled(false), false);
    assert.equal(storage.getItem(LIVE_PREF_KEY), '0');
    await flushMicrotasks();
    assert.equal(clearedRemote, 1);
    assert.equal(timers2.count(), 0);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});

test('tracker membaca koordinat Geolocation standar (latitude/longitude) dan melaporkan gagal kirim', async () => {
  const storage = makeMemoryStorage();
  const geo = makeGeolocation();
  const timers = makeTimers();
  const sent = [];
  let now = 2_000_000;
  let failSend = false;

  const tracker = createCourierLiveTracker({
    send: async (payload) => {
      if (failSend) throw new Error('403');
      sent.push(payload);
    },
    clearRemote: async () => {},
    isActive: () => true,
    storage,
    geolocationApi: geo,
    nowFn: () => now,
    ...timers,
  });

  tracker.sync();
  geo.emit(-6.2615, 106.8142, 12.4);
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { lat: -6.2615, lng: 106.8142, accuracy_m: 12 });
  assert.equal(tracker.getStatus(), 'active');

  // Bentuk koordinat yang salah (lat/lng) tidak boleh menghasilkan kiriman.
  geo.emitRaw({ coords: { lat: -6.3, lng: 106.9, accuracy: 5 } });
  await flushMicrotasks();
  assert.equal(sent.length, 1);

  // Pengiriman gagal tidak boleh tampak "aktif"; status menjadi error.
  now += 50_000;
  failSend = true;
  geo.emit(-6.27, 106.82, 10);
  await flushMicrotasks();
  assert.equal(sent.length, 1);
  assert.equal(tracker.getStatus(), 'error');

  // Pulih -> kirim lagi dan kembali aktif.
  failSend = false;
  geo.emit(-6.271, 106.821, 11);
  await flushMicrotasks();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { lat: -6.271, lng: 106.821, accuracy_m: 11 });
  assert.equal(tracker.getStatus(), 'active');

  tracker.stop();
  assert.equal(tracker.getStatus(), 'idle');
  assert.equal(timers.count(), 0);
});

test('keep-alive mengirim ulang posisi terakhir saat HP diam selama antrean aktif', async () => {
  const storage = makeMemoryStorage();
  const geo = makeGeolocation();
  const timers = makeTimers();
  const sent = [];
  let now = 3_000_000;

  const tracker = createCourierLiveTracker({
    send: async (payload) => sent.push(payload),
    clearRemote: async () => {},
    isActive: () => true,
    storage,
    geolocationApi: geo,
    nowFn: () => now,
    ...timers,
  });

  tracker.sync();
  geo.emit(1.0117, 103.3879, 30);
  await flushMicrotasks();
  assert.equal(sent.length, 1);

  // Belum 45 dtk dan tidak bergerak -> tidak mengirim.
  now += 20_000;
  timers.tick();
  await flushMicrotasks();
  assert.equal(sent.length, 1);

  // 45 dtk sejak kirim terakhir -> keep-alive mengirim ulang koordinat terakhir.
  now += 25_000;
  timers.tick();
  await flushMicrotasks();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(tracker.getStatus(), 'active');

  // Belum 45 dtk berikutnya -> hemat kuota.
  now += 12_000;
  timers.tick();
  await flushMicrotasks();
  assert.equal(sent.length, 2);

  // Lewat 45 dtk -> keep-alive berikutnya.
  now += 33_000;
  timers.tick();
  await flushMicrotasks();
  assert.equal(sent.length, 3);

  tracker.stop();
  assert.equal(timers.count(), 0);
});

test('sw.js memasukkan courier-live.js ke precache shell & menaikkan versi cache', () => {
  const sw = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /'\.\/js\/courier-live\.js'/);
  assert.match(sw, /kas-food-shell-v3/);
});
