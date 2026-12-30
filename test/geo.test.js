import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRoutedOrders,
  buildRoutedOrdersAsync,
  clearGeoCaches,
  extractCoordsFromMapsInput,
  fetchRouteGeometry,
  haversineKm,
  isValidCoord,
  resolveGoogleMapsLink,
} from '../server/geo.js';

test('isValidCoord memvalidasi rentang koordinat bumi dengan benar', () => {
  assert.equal(isValidCoord(-6.2615, 106.8142), true);
  assert.equal(isValidCoord(0, 0), true);
  assert.equal(isValidCoord(91, 106), false);
  assert.equal(isValidCoord(-6, 181), false);
  assert.equal(isValidCoord(NaN, 106), false);
  assert.equal(isValidCoord(null, 106), false);
});

test('haversineKm menghitung jarak mendekati nilai sebenarnya', () => {
  const km = haversineKm(-6.1754, 106.8272, -6.1944, 106.8229);
  assert.ok(km > 1.9 && km < 2.4, `Jarak tak terduga: ${km}`);
  assert.equal(haversineKm(-6.2, 106.8, -6.2, 106.8), 0);
});

test('buildRoutedOrders mengurutkan dengan Rute Optimasi Berantai (Nearest Neighbor)', () => {
  const origin = { lat: 0, lng: 0 };
  const orders = [
    { id: 1, order_code: 'KAS-001', delivery_status: 'BELUM_DIANTAR', lat: 0, lng: -0.012 }, // C
    { id: 2, order_code: 'KAS-002', delivery_status: 'BELUM_DIANTAR', lat: 0.01, lng: 0.01 }, // B
    { id: 3, order_code: 'KAS-003', delivery_status: 'BELUM_DIANTAR', lat: 0, lng: 0.01 },   // A
  ];

  const routed = buildRoutedOrders(origin, orders);
  assert.deepEqual(
    routed.active.map((o) => o.order_code),
    ['KAS-003', 'KAS-002', 'KAS-001']
  );
  assert.deepEqual(
    routed.active.map((o) => o.route_order),
    [1, 2, 3]
  );
  assert.equal(routed.active[0].from_label, 'Toko');
  assert.equal(routed.active[1].from_label, '#1');
  assert.equal(routed.active[2].from_label, '#2');
  assert.equal(routed.distance_source, 'straight');
  assert.ok(routed.total_route_km > 4 && routed.total_route_km < 5);
  assert.ok(routed.total_route_min > 0);
});

test('buildRoutedOrders memisahkan pesanan tanpa koordinat dan pesanan selesai', () => {
  const origin = { lat: -6.2615, lng: 106.8142 };
  const orders = [
    { id: 1, order_code: 'KAS-001', delivery_status: 'BELUM_DIANTAR', lat: null, lng: null },
    { id: 2, order_code: 'KAS-002', delivery_status: 'BELUM_DIANTAR', lat: -6.262, lng: 106.815 },
    { id: 3, order_code: 'KAS-003', delivery_status: 'SELESAI', lat: -6.26, lng: 106.81, delivered_at: '2026-12-29T10:00:00.000Z' },
    { id: 4, order_code: 'KAS-004', delivery_status: 'SELESAI', lat: -6.27, lng: 106.82, delivered_at: '2026-12-29T11:30:00.000Z' },
  ];

  const routed = buildRoutedOrders(origin, orders);
  assert.equal(routed.active.length, 2);
  assert.equal(routed.active[0].order_code, 'KAS-002');
  assert.equal(routed.active[0].route_order, 1);
  assert.equal(routed.active[1].order_code, 'KAS-001');
  assert.equal(routed.active[1].route_order, null);

  assert.equal(routed.completed.length, 2);
  assert.deepEqual(
    routed.completed.map((o) => o.order_code),
    ['KAS-004', 'KAS-003']
  );
});

test('extractCoordsFromMapsInput memprioritaskan !3d!4d dan memvalidasi host Google Maps', () => {
  // Koordinat langsung (koma & spasi)
  assert.deepEqual(extractCoordsFromMapsInput('-6.2615, 106.8142'), {
    lat: -6.2615,
    lng: 106.8142,
    source: 'direct',
  });
  assert.deepEqual(extractCoordsFromMapsInput('-6.2615 106.8142'), {
    lat: -6.2615,
    lng: 106.8142,
    source: 'direct',
  });

  // Prioritas !3d!4d di atas viewport @lat,lng
  const placeUrl = 'https://www.google.com/maps/place/KAS+Food/@-6.2000,106.8000,17z/data=!3m1!4b1!8m2!3d-6.261512!4d106.814234';
  assert.deepEqual(extractCoordsFromMapsInput(placeUrl), {
    lat: -6.261512,
    lng: 106.814234,
    source: 'url',
  });

  // Query param resmi
  assert.deepEqual(extractCoordsFromMapsInput('https://www.google.com/maps?q=-6.2562,106.8186'), {
    lat: -6.2562,
    lng: 106.8186,
    source: 'url',
  });
  assert.deepEqual(extractCoordsFromMapsInput('https://www.google.com/maps/search/?api=1&query=-6.2518,106.8169'), {
    lat: -6.2518,
    lng: 106.8169,
    source: 'url',
  });
  assert.deepEqual(extractCoordsFromMapsInput('https://www.google.com/maps/dir/?api=1&destination=-6.2834,106.8205'), {
    lat: -6.2834,
    lng: 106.8205,
    source: 'url',
  });
  assert.deepEqual(extractCoordsFromMapsInput('https://maps.google.com/?ll=-6.2651,106.8235'), {
    lat: -6.2651,
    lng: 106.8235,
    source: 'url',
  });
  assert.deepEqual(extractCoordsFromMapsInput('https://google.com/maps?center=-6.2901,106.8162'), {
    lat: -6.2901,
    lng: 106.8162,
    source: 'url',
  });

  // Viewport fallback jika tidak ada !3d!4d atau query param
  assert.deepEqual(extractCoordsFromMapsInput('https://www.google.com/maps/@-6.2711,106.8222,17z'), {
    lat: -6.2711,
    lng: 106.8222,
    source: 'url',
  });

  // Host asing / HTTP / invalid harus ditolak
  assert.equal(extractCoordsFromMapsInput('https://evil.example.com/maps?q=-6.2615,106.8142'), null);
  assert.equal(extractCoordsFromMapsInput('http://www.google.com/maps?q=-6.2615,106.8142'), null);
  assert.equal(extractCoordsFromMapsInput('https://goo.gl/other/abc'), null);
  assert.equal(extractCoordsFromMapsInput('bukan koordinat'), null);
  assert.equal(extractCoordsFromMapsInput('99.123, 106.8'), null);
});

test('resolveGoogleMapsLink mengikuti redirect resmi, menolak SSRF, dan membatasi maks 3 hop', async () => {
  // 1. Redirect valid maps.app.goo.gl -> www.google.com/maps/place/...
  const validFetch = async () => ({
    status: 302,
    headers: new Headers({
      location: 'https://www.google.com/maps/place/Test/@-6.20,106.80,15z/data=!3d-6.2615!4d106.8142',
    }),
  });
  const resolved = await resolveGoogleMapsLink('https://maps.app.goo.gl/abc123', { fetchImpl: validFetch });
  assert.deepEqual(resolved, { lat: -6.2615, lng: 106.8142, source: 'shortlink' });

  // 2. Redirect ke host asing / localhost / http harus ditolak
  for (const badTarget of [
    'http://www.google.com/maps?q=-6.26,106.81',
    'https://localhost:3000/api/health',
    'https://127.0.0.1/secret',
    'https://evil.example.com/maps?q=-6.26,106.81',
  ]) {
    await assert.rejects(
      () =>
        resolveGoogleMapsLink('https://maps.app.goo.gl/bad', {
          fetchImpl: async () => ({ status: 302, headers: new Headers({ location: badTarget }) }),
        }),
      /ditolak|resmi/i
    );
  }

  // 3. Input langsung non-Google ditolak tanpa fetch
  await assert.rejects(
    () =>
      resolveGoogleMapsLink('https://evil.example.com/maps', {
        fetchImpl: async () => {
          throw new Error('Tidak boleh dipanggil');
        },
      }),
    /resmi/i
  );

  // 4. Batas maksimal 3 redirect
  let hops = 0;
  await assert.rejects(
    () =>
      resolveGoogleMapsLink('https://maps.app.goo.gl/loop0', {
        fetchImpl: async () => {
          hops += 1;
          return {
            status: 302,
            headers: new Headers({ location: `https://maps.app.goo.gl/loop${hops}` }),
          };
        },
      }),
    /redirect|pengalihan/i
  );
  assert.equal(hops, 4); // hop 0, 1, 2, 3 -> ditolak pada batas ke-3
});

test('buildRoutedOrdersAsync memakai matriks jarak jalan OSRM, eta_min durasi, dan cache 15 menit', async () => {
  clearGeoCaches();
  const origin = { lat: -6.2000, lng: 106.8000 };
  // Secara garis lurus, order 10 lebih dekat ke origin daripada order 20.
  // Tapi pada matriks jalan buatan kita, order 20 jauh lebih dekat lewat jalan raya!
  const orders = [
    { id: 10, order_code: 'KAS-010', delivery_status: 'BELUM_DIANTAR', lat: -6.2010, lng: 106.8010 },
    { id: 20, order_code: 'KAS-020', delivery_status: 'BELUM_DIANTAR', lat: -6.2200, lng: 106.8200 },
  ];

  let calls = 0;
  const mockMatrixFn = async (points) => {
    calls += 1;
    assert.equal(points.length, 3); // origin, id 10, id 20
    return {
      // [origin, id10, id20] dalam meter
      distances: [
        [0, 5000, 1200],
        [5000, 0, 2000],
        [1200, 2000, 0],
      ],
      // dalam detik
      durations: [
        [0, 900, 180], // origin -> id20: 3 mnt
        [900, 0, 300],
        [180, 300, 0], // id20 -> id10: 5 mnt
      ],
    };
  };

  const first = await buildRoutedOrdersAsync(origin, orders, { routeMatrixFn: mockMatrixFn });
  assert.equal(first.distance_source, 'road');
  assert.deepEqual(first.active.map((o) => o.order_code), ['KAS-020', 'KAS-010']);
  assert.equal(first.active[0].leg_km, 1.2);
  assert.equal(first.active[0].eta_min, 5); // 180s = 3 mnt + 2 mnt serah terima
  assert.equal(first.active[1].leg_km, 2);
  assert.equal(first.active[1].cumulative_km, 3.2);
  assert.equal(first.active[1].eta_min, 12); // (180+300)s = 8 mnt + 4 mnt serah terima
  assert.equal(first.total_route_km, 3.2);
  assert.equal(first.total_route_min, 12);

  // Panggilan kedua dengan koordinat sama harus hit cache (calls tetap 1)
  const second = await buildRoutedOrdersAsync(origin, [...orders].reverse(), { routeMatrixFn: mockMatrixFn });
  assert.equal(calls, 1);
  assert.equal(second.distance_source, 'road');
  assert.deepEqual(second.active.map((o) => o.order_code), ['KAS-020', 'KAS-010']);
});

test('buildRoutedOrdersAsync fallback ke Haversine saat OSRM gagal', async () => {
  clearGeoCaches();
  const origin = { lat: -6.2615, lng: 106.8142 };
  const orders = [
    { id: 30, order_code: 'KAS-030', delivery_status: 'BELUM_DIANTAR', lat: -6.2625, lng: 106.8152 },
  ];

  const res = await buildRoutedOrdersAsync(origin, orders, {
    routeMatrixFn: async () => {
      throw new Error('OSRM down');
    },
  });
  assert.equal(res.distance_source, 'straight');
  assert.equal(res.active[0].distance_source, 'straight');
  assert.equal(res.active[0].route_order, 1);
});

test('fetchRouteGeometry mengembalikan GeoJSON LineString dan null saat error', async () => {
  clearGeoCaches();
  const origin = { lat: -6.2615, lng: 106.8142 };
  const stops = [{ lat: -6.2562, lng: 106.8186 }];

  const geom = await fetchRouteGeometry(origin, stops, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        code: 'Ok',
        routes: [
          {
            geometry: {
              type: 'LineString',
              coordinates: [
                [106.8142, -6.2615],
                [106.8165, -6.2590],
                [106.8186, -6.2562],
              ],
            },
          },
        ],
      }),
    }),
  });
  assert.equal(geom.type, 'LineString');
  assert.equal(geom.coordinates.length, 3);

  clearGeoCaches();
  const failed = await fetchRouteGeometry(origin, stops, {
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(failed, null);
});
