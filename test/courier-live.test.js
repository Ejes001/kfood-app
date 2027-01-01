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
    emit(lat, lng, accuracy = 25) { lastSuccess?.({ coords: { lat, lng, accuracy } }); },
    fail(code) { lastError?.({ code }); },
    getWatchOptions: () => watchOptions,
    getCleared: () => cleared,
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
  const sent = [];
  const statuses = [];
  let active = true;
  let now = 1_000_000;
  let visible = true;

  globalThis.document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { if (type === 'visibilitychange') this._onVisibility = fn; },
  };

  const tracker = createCourierLiveTracker({
    send: async (payload) => sent.push(payload),
    clearRemote: async () => {},
    isActive: () => active,
    onStatusChange: (s) => statuses.push(s),
    storage,
    geolocationApi: geo,
    nowFn: () => now,
  });

  assert.equal(tracker.isSupported(), true);
  assert.equal(tracker.isEnabled(), true);

  tracker.sync();
  assert.equal(geo.getWatchOptions().enableHighAccuracy, false);
  geo.emit(1.0117, 103.3879, 30);
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { lat: 1.0117, lng: 103.3879, accuracy_m: 30 });
  assert.equal(tracker.getStatus(), 'active');

  // Posisi diam < 12 dtk tidak mengirim ulang
  now += 5_000;
  geo.emit(1.011701, 103.387901, 30);
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // Tab tersembunyi -> watch dilepas
  visible = false;
  globalThis.document.visibilityState = 'hidden';
  globalThis.document._onVisibility();
  assert.equal(geo.getCleared(), 1);
  assert.equal(tracker.getStatus(), 'idle');

  globalThis.document.visibilityState = 'visible';
  globalThis.document._onVisibility();
  assert.equal(tracker.getStatus(), 'waiting');

  // Izin lokasi ditolak -> berhenti & status denied
  geo.fail(1);
  assert.equal(tracker.getStatus(), 'denied');
  assert.equal(statuses.at(-1), 'denied');

  // Opt-out -> preferensi tersimpan & remote dibersihkan
  let clearedRemote = 0;
  const tracker2 = createCourierLiveTracker({
    send: async () => {},
    clearRemote: async () => { clearedRemote += 1; },
    isActive: () => active,
    storage,
    geolocationApi: makeGeolocation(),
  });
  assert.equal(tracker2.setEnabled(false), false);
  assert.equal(storage.getItem(LIVE_PREF_KEY), '0');
  await Promise.resolve();
  assert.equal(clearedRemote, 1);

  delete globalThis.document;
  void visible;
});

test('sw.js memasukkan courier-live.js ke precache shell', () => {
  const sw = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /'\.\/js\/courier-live\.js'/);
});
