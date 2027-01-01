let leafletPromise = null;

// Self-hosted Leaflet 1.9.4 — tidak bergantung pada CDN eksternal (aman dengan CSP script-src 'self'
// dan tetap berfungsi saat di-host di subpath GitHub Pages seperti /nama-repo/).
const LEAFLET_CSS = new URL('../vendor/leaflet/leaflet.css', import.meta.url).href;
const LEAFLET_JS = new URL('../vendor/leaflet/leaflet.js', import.meta.url).href;

// Kebijakan Tile Usage Policy OpenStreetMap (https://operations.osmfoundation.org/policies/tiles/):
// - URL kanonis tanpa subdomain {s} (https://tile.openstreetmap.org/{z}/{x}/{y}.png).
// - Wajib mengirim header HTTP Referer: referrerPolicy 'strict-origin-when-cross-origin'
//   hanya mengirim origin situs (bukan path/query/hash), sekalipun halaman memakai no-referrer.
// - Atribusi terlihat dengan tautan ke halaman lisensi OpenStreetMap.
export const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const OSM_TILE_OPTIONS = Object.freeze({
  maxZoom: 19,
  referrerPolicy: 'strict-origin-when-cross-origin',
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
});

/**
 * Satu-satunya cara memasang tile OSM di semua peta (Kurir, picker Admin, posisi Kurir live)
 * agar konfigurasi kebijakan OSM tidak menyimpang antar layar.
 */
export function addOsmTileLayer(L, map) {
  return L.tileLayer(OSM_TILE_URL, { ...OSM_TILE_OPTIONS }).addTo(map);
}

/**
 * Lazy-loader Leaflet: pustaka peta hanya dimuat ketika Admin atau Kurir
 * benar-benar membuka peta sehingga aplikasi tetap ringan.
 */
export function loadLeaflet() {
  if (window.L) {
    return Promise.resolve(window.L);
  }
  if (leafletPromise) {
    return leafletPromise;
  }

  leafletPromise = new Promise((resolve, reject) => {
    const existingLink = [...document.querySelectorAll('link[rel="stylesheet"]')].find(
      (el) => el.href === LEAFLET_CSS
    );
    if (!existingLink) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = LEAFLET_CSS;
      document.head.appendChild(link);
    }

    const script = document.createElement('script');
    script.src = LEAFLET_JS;
    script.async = true;
    script.onload = () => {
      if (window.L) {
        resolve(window.L);
      } else {
        leafletPromise = null;
        reject(new Error('Pustaka peta gagal dimuat.'));
      }
    };
    script.onerror = () => {
      leafletPromise = null;
      reject(new Error('Pustaka peta lokal tidak dapat dimuat.'));
    };
    document.head.appendChild(script);
  });

  return leafletPromise;
}
