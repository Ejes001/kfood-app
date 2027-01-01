import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { OSM_TILE_URL, OSM_TILE_OPTIONS, addOsmTileLayer } from '../public/js/map-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const FORBIDDEN_REFERRER_POLICIES = new Set(['no-referrer', 'same-origin']);

test('konfigurasi tile OSM memenuhi Tile Usage Policy (URL kanonis, Referer, atribusi berlisensi)', () => {
  assert.equal(OSM_TILE_URL, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  assert.equal(OSM_TILE_URL.includes('{s}'), false, 'Subdomain {s} tidak dipakai oleh kebijakan OSM');
  assert.ok(
    !FORBIDDEN_REFERRER_POLICIES.has(OSM_TILE_OPTIONS.referrerPolicy),
    'referrerPolicy tile tidak boleh memblokir Referer'
  );
  assert.match(OSM_TILE_OPTIONS.attribution, /OpenStreetMap/);
  assert.match(OSM_TILE_OPTIONS.attribution, /https:\/\/www\.openstreetmap\.org\/copyright/);
});

test('addOsmTileLayer memasang layer ke peta dengan opsi salinan yang aman', () => {
  const calls = [];
  const fakeMap = { id: 'map' };
  const expectedLayer = { id: 'layer' };
  const L = {
    tileLayer(url, options) {
      calls.push({ url, options });
      return {
        addTo(map) {
          assert.equal(map, fakeMap);
          return expectedLayer;
        },
      };
    },
  };

  const result = addOsmTileLayer(L, fakeMap);
  assert.equal(result, expectedLayer);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, OSM_TILE_URL);
  assert.equal(calls[0].options.referrerPolicy, OSM_TILE_OPTIONS.referrerPolicy);
  calls[0].options.referrerPolicy = 'no-referrer';
  assert.notEqual(OSM_TILE_OPTIONS.referrerPolicy, 'no-referrer', 'Mutasi opsi tidak mengubah konstanta');
});

test('Leaflet 1.9.4 benar-benar mengirim referrerpolicy pada elemen <img> tile yang dibuat', () => {
  const leafletSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'vendor/leaflet/leaflet.js'), 'utf8');
  const makeEl = (tag) => ({
    tagName: String(tag || '').toUpperCase(),
    style: {},
    className: '',
    firstChild: { namespaceURI: '' },
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute(name, val) { this[name] = val; },
    getAttribute(name) { return this[name] ?? null; },
    removeAttribute(name) { delete this[name]; },
    appendChild(child) { return child; },
    addEventListener() {},
    removeEventListener() {},
    getContext() { return {}; },
  });

  const sandbox = {
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      platform: 'Win32',
    },
    document: {
      documentElement: { style: {} },
      createElement: (t) => makeEl(t),
      createElementNS: (_ns, t) => makeEl(t),
      createTextNode: (t) => ({ textContent: t }),
      addEventListener() {},
      removeEventListener() {},
    },
    setTimeout,
    clearTimeout,
    devicePixelRatio: 1,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(leafletSrc, sandbox);

  const L = sandbox.L;
  const layer = L.tileLayer(OSM_TILE_URL, { ...OSM_TILE_OPTIONS });
  layer._tileZoom = 13; // Level zoom tile aktif (di browser diisi saat layer terpasang ke peta).
  const img = layer.createTile({ x: 6432, y: 4136, z: 13 }, () => {});

  assert.equal(img.referrerPolicy, 'strict-origin-when-cross-origin');
  assert.equal(img.src, 'https://tile.openstreetmap.org/13/6432/4136.png');
});

test('semua peta memakai addOsmTileLayer dan CSP/meta referrer mengizinkan Referer ke tile OSM', () => {
  const jsDir = path.join(PUBLIC_DIR, 'js');
  for (const file of fs.readdirSync(jsDir).filter((f) => f.endsWith('.js'))) {
    const content = fs.readFileSync(path.join(jsDir, file), 'utf8');
    assert.equal(
      content.includes('{s}.tile.openstreetmap.org'),
      false,
      `${file} masih memakai subdomain tile {s}`
    );
    if (file !== 'map-loader.js') {
      assert.equal(/\.tileLayer\s*\(/.test(content), false, `${file} harus memakai addOsmTileLayer()`);
    }
  }

  const adminSrc = fs.readFileSync(path.join(jsDir, 'admin.js'), 'utf8');
  const courierSrc = fs.readFileSync(path.join(jsDir, 'courier.js'), 'utf8');
  assert.equal((adminSrc.match(/addOsmTileLayer\(/g) || []).length, 3, 'Admin punya 3 peta (order, toko, live Kurir)');
  assert.equal((courierSrc.match(/addOsmTileLayer\(/g) || []).length, 1, 'Kurir punya 1 peta rute');

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const metaMatch = html.match(/<meta name="referrer" content="([^"]+)">/);
  assert.ok(metaMatch, 'Meta referrer wajib ada');
  assert.ok(!FORBIDDEN_REFERRER_POLICIES.has(metaMatch[1]), 'Meta referrer tidak boleh memblokir Referer ke OSM');
  const cspMatch = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(cspMatch);
  assert.match(cspMatch[1], /img-src [^;]*https:\/\/tile\.openstreetmap\.org/);

  const serverSrc = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  assert.match(serverSrc, /img-src 'self' data: https:\/\/tile\.openstreetmap\.org/);

  const apiSrc = fs.readFileSync(path.join(jsDir, 'api.js'), 'utf8');
  assert.match(apiSrc, /referrerPolicy: 'no-referrer'/, 'Request API tidak ikut mengirim Referer');

  const swSrc = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  assert.match(swSrc, /\.\/js\/map-loader\.js/);
  assert.match(swSrc, /url\.origin !== self\.location\.origin/, 'SW tidak meng-cache tile OSM lintas origin');
});
