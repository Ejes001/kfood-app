let leafletPromise = null;

// Self-hosted Leaflet 1.9.4 — tidak bergantung pada CDN eksternal (aman dengan CSP script-src 'self'
// dan tetap berfungsi saat di-host di subpath GitHub Pages seperti /nama-repo/).
const LEAFLET_CSS = new URL('../vendor/leaflet/leaflet.css', import.meta.url).href;
const LEAFLET_JS = new URL('../vendor/leaflet/leaflet.js', import.meta.url).href;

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
