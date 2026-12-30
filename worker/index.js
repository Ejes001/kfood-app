import { createApiHandler } from '../shared/api-handler.js';

// Cache handler per objek `env` (bukan per binding DB): objek `env` selalu baru saat secret
// (mis. AUTH_PEPPER) diganti, sehingga closure handler tidak pernah memakai secret lama.
// Cache inisialisasi PIN tetap dibagi per instance DB di shared/schema.js agar tetap hemat query.
const handlerByEnv = new WeakMap();

function getApiHandler(env) {
  if (!env?.DB) {
    throw new Error('Binding D1 "DB" belum dikonfigurasi di wrangler.toml.');
  }
  let handler = handlerByEnv.get(env);
  if (!handler) {
    handler = createApiHandler({
      db: env.DB,
      env,
      deps: {
        seed: String(env.SEED_DEMO || '') === '1',
        // Produksi online tidak memakai data contoh kecuali SEED_DEMO sengaja diaktifkan.
      },
    });
    handlerByEnv.set(env, handler);
  }
  return handler;
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const api = getApiHandler(env);
      const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
      const response = await api.handle(request, {
        clientIp,
        waitUntil: (promise) => ctx.waitUntil(promise),
      });
      return withSecurityHeaders(
        response || new Response(JSON.stringify({ error: 'Endpoint tidak ditemukan.' }), { status: 404 })
      );
    }

    // Worker hanya menyediakan API; antarmuka pengguna di-hosting di GitHub Pages.
    return withSecurityHeaders(
      new Response(
        JSON.stringify({
          ok: true,
          service: 'Kurir KAS Food API',
          health: '/api/health',
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }
      )
    );
  },
};
