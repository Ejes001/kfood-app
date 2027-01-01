import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiHandler } from '../shared/api-handler.js';
import { generatePepper, isValidPinFormat } from '../shared/auth.js';
import { verifyLegacyScryptPin } from './auth.js';
import { initDatabase } from './db.js';
import { createNodeD1Adapter } from './d1-adapter.js';
import { getLanAddresses } from './network.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DEFAULT_DB_PATH = path.resolve(__dirname, '../data/app.db');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function buildCspHeader() {
  const connectExtra = process.env.WORKER_API_ORIGIN ? ` ${process.env.WORKER_API_ORIGIN}` : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
    `connect-src 'self' https://*.workers.dev${connectExtra}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Content-Security-Policy', buildCspHeader());
}

function serveStaticFile(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (decodedPath.includes('\0') || decodedPath.split(/[\\/]/).includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (decodedPath === '/' || decodedPath === '') {
    decodedPath = '/index.html';
  }

  const targetPath = path.resolve(PUBLIC_DIR, `.${decodedPath}`);
  if (!targetPath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(targetPath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(targetPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl =
      ext === '.html'
        ? 'no-cache'
        : targetPath.includes(`${path.sep}vendor${path.sep}`)
          ? 'public, max-age=86400'
          : 'public, max-age=300';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(targetPath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  });
}

async function readNodeRequestBody(req, maxBytes = 128 * 1024) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Body terlalu besar.'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function generateEightDigitPin() {
  return String(crypto.randomInt(10_000_000, 100_000_000));
}

function loadOrCreateLocalSecurity({ dbPath, initialAdminPin, initialCourierPin, authPepper }) {
  const isMemory = !dbPath || dbPath === ':memory:';
  const dir = isMemory ? null : path.dirname(path.resolve(dbPath));
  const secretsFile = dir ? path.join(dir, '.kas-local-security.json') : null;

  let saved = {};
  if (secretsFile && fs.existsSync(secretsFile)) {
    try {
      saved = JSON.parse(fs.readFileSync(secretsFile, 'utf8')) || {};
    } catch {
      saved = {};
    }
  }

  const pepper =
    authPepper ||
    process.env.AUTH_PEPPER ||
    (typeof saved.auth_pepper === 'string' && saved.auth_pepper.length >= 32 ? saved.auth_pepper : '') ||
    generatePepper();

  let adminPin =
    (isValidPinFormat(initialAdminPin) && String(initialAdminPin)) ||
    (isValidPinFormat(process.env.ADMIN_PIN) ? process.env.ADMIN_PIN : null) ||
    (isValidPinFormat(saved.admin_pin) ? saved.admin_pin : null) ||
    generateEightDigitPin();

  let courierPin =
    (isValidPinFormat(initialCourierPin) && String(initialCourierPin)) ||
    (isValidPinFormat(process.env.COURIER_PIN) ? process.env.COURIER_PIN : null) ||
    (isValidPinFormat(saved.courier_pin) ? saved.courier_pin : null) ||
    generateEightDigitPin();

  if (courierPin === adminPin) {
    courierPin = adminPin === '99999999' ? '88888888' : String(Number(adminPin) + 1);
  }

  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    const payload = { auth_pepper: pepper, admin_pin: adminPin, courier_pin: courierPin };
    fs.writeFileSync(secretsFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
    try { fs.chmodSync(secretsFile, 0o600); } catch { /* Windows */ }

    const noteFile = path.join(dir, 'PIN-AWAL-LOKAL.txt');
    const note =
      'Kurir KAS Food - Mode Lokal\r\n' +
      '=====================================\r\n' +
      `PIN Admin awal   : ${adminPin}\r\n` +
      `PIN Kurir awal   : ${courierPin}\r\n\r\n` +
      'Catatan: PIN ini dipasang saat database masih kosong (belum pernah diisi).\r\n' +
      'Jika Anda sudah mengganti PIN lewat menu Pengaturan, gunakan PIN terbaru Anda.\r\n' +
      'File ini tidak ikut di-upload ke GitHub (folder data/ ada di .gitignore).\r\n';
    fs.writeFileSync(noteFile, note, { mode: 0o600 });
    try { fs.chmodSync(noteFile, 0o600); } catch { /* Windows */ }
  }

  return { pepper, adminPin, courierPin };
}

export function createApp({
  dbPath = process.env.DB_PATH || DEFAULT_DB_PATH,
  seed = process.env.SEED_DEMO === '1',
  initialAdminPin = process.env.ADMIN_PIN,
  initialCourierPin = process.env.COURIER_PIN,
  authPepper,
  port = Number(process.env.PORT) || 3000,
  allowedOrigins,
  geocodeFn,
  routeMatrixFn,
  routeGeometryFn,
  resolveMapsLinkFn,
  fetchImpl,
} = {}) {
  const sqliteDb = initDatabase({ dbPath });
  const db = createNodeD1Adapter(sqliteDb);

  const localSec = loadOrCreateLocalSecurity({
    dbPath,
    initialAdminPin,
    initialCourierPin,
    authPepper,
  });

  const runtimeEnv = {
    AUTH_PEPPER: localSec.pepper,
    ADMIN_PIN: localSec.adminPin,
    COURIER_PIN: localSec.courierPin,
    ALLOWED_ORIGINS: allowedOrigins || process.env.ALLOWED_ORIGINS || '',
  };

  let boundPort = port;
  const api = createApiHandler({
    db,
    env: runtimeEnv,
    deps: {
      localMode: true,
      seed: Boolean(seed),
      legacyVerifyPin: verifyLegacyScryptPin,
      getNetworkInfo: () => {
        const actualPort = boundPort;
        return {
          port: actualPort,
          localhost_url: `http://localhost:${actualPort}`,
          lan: getLanAddresses(actualPort),
        };
      },
      geocodeFn,
      routeMatrixFn,
      routeGeometryFn,
      resolveMapsLinkFn,
      fetchImpl,
    },
  });

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);
    const hostHeader = req.headers.host || `localhost:${port}`;
    const proto = req.socket?.encrypted ? 'https' : 'http';
    let url;
    try {
      url = new URL(req.url || '/', `${proto}://${hostHeader}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        const body = await readNodeRequestBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          if (key.toLowerCase() === 'host') continue;
          headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
        }
        const request = new Request(`${proto}://${hostHeader}${url.pathname}${url.search}`, {
          method: req.method || 'GET',
          headers,
          body,
        });
        const clientIp =
          process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']
            ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
            : req.socket?.remoteAddress || 'local';
        const apiRes = await api.handle(request, { clientIp });
        if (apiRes) {
          res.writeHead(apiRes.status, Object.fromEntries(apiRes.headers.entries()));
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(Buffer.from(await apiRes.arrayBuffer()));
          }
          return;
        }
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 500;
        if (!res.headersSent) {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ error: status === 413 ? 'Ukuran data terlalu besar.' : 'Kesalahan server.' }));
        return;
      }
    }

    serveStaticFile(req, res, url.pathname);
  });

  function close() {
    return new Promise((resolve) => {
      server.close(() => {
        try { sqliteDb.close(); } catch { /* abaikan */ }
        resolve();
      });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return {
    server,
    db,
    close,
    localCredentials: {
      adminPin: localSec.adminPin,
      courierPin: localSec.courierPin,
    },
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const app = createApp({ port });

  app.server.listen(port, host, () => {
    const address = app.server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    const lan = getLanAddresses(actualPort);
    console.log('');
    console.log('======================================================');
    console.log('  Kurir KAS Food - Mode Lokal Aktif (terlindungi PIN)');
    console.log('======================================================');
    console.log(`  Laptop (Admin) : http://localhost:${actualPort}/#admin`);
    console.log(`  Laptop (Kurir) : http://localhost:${actualPort}/#kurir`);
    if (lan.length > 0) {
      console.log('  Akses HP (Wi-Fi yang sama):');
      for (const item of lan) {
        console.log(`    - ${item.url}/#kurir`);
      }
    }
    console.log('------------------------------------------------------');
    console.log(`  PIN Admin awal : ${app.localCredentials.adminPin}`);
    console.log(`  PIN Kurir awal : ${app.localCredentials.courierPin}`);
    console.log('  (Tercatat juga di data/PIN-AWAL-LOKAL.txt; berlaku bila belum diganti)');
    console.log('  Data pelanggan & alamat TIDAK bisa dibuka tanpa login PIN.');
    console.log('======================================================');
    console.log('');
  });

  const shutdown = async () => {
    console.log('\nMenutup server Kurir KAS Food...');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
