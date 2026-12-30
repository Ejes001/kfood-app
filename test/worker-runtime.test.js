import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WRANGLER_BIN = path.join(ROOT_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function runCommand(args, { cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        CI: 'true',
        WRANGLER_HIDE_BANNER: 'true',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        child.kill('SIGKILL');
      }
      reject(new Error(`Perintah timeout: ${args.join(' ')}\n${out}\n${err}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

function tomlPath(p) {
  return `"${String(p).replaceAll('\\', '/').replaceAll('"', '\\"')}"`;
}

test('Cloudflare Workers runtime asli (wrangler dev --local + D1): PIN secret, CORS, RBAC & anti brute-force tanpa CPU limit', { timeout: 180_000 }, async (t) => {
  if (!fs.existsSync(WRANGLER_BIN)) {
    t.skip('Wrangler tidak terpasang di node_modules; jalankan npm install untuk mengaktifkan uji ini.');
    return;
  }

  const tempBase =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode')
      : os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(tempBase, 'kas-wrangler-test-'));
  const persistDir = path.join(tempDir, 'd1-state');

  const pepper = `test-${crypto.randomUUID().replaceAll('-', '')}-pepper-0123456789abcdef`;
  const testAdminPin = '246813';
  const testCourierPin = '135790';

  const configPath = path.join(tempDir, 'wrangler.toml');
  fs.writeFileSync(
    configPath,
    [
      'name = "kas-food-runtime-test"',
      `main = ${tomlPath(path.join(ROOT_DIR, 'worker', 'index.js'))}`,
      'compatibility_date = "2026-12-01"',
      'compatibility_flags = ["nodejs_compat"]',
      'workers_dev = true',
      '',
      '[vars]',
      'ALLOWED_ORIGINS = "https://toko.github.io"',
      'PUBLIC_APP_URL = "https://toko.github.io/kas-food/"',
      '',
      '[[d1_databases]]',
      'binding = "DB"',
      'database_name = "kasfood-db"',
      'database_id = "00000000-0000-0000-0000-000000000000"',
      `migrations_dir = ${tomlPath(path.join(ROOT_DIR, 'migrations'))}`,
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    path.join(tempDir, '.dev.vars'),
    [
      `AUTH_PEPPER="${pepper}"`,
      `ADMIN_PIN="${testAdminPin}"`,
      `COURIER_PIN="${testCourierPin}"`,
      '',
    ].join('\n'),
    'utf8'
  );

  let devChild = null;
  const cleanup = () => {
    if (devChild && devChild.exitCode === null) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(devChild.pid), '/T', '/F'], { windowsHide: true });
        } else {
          process.kill(-devChild.pid, 'SIGKILL');
        }
      } catch {
        try { devChild.kill('SIGKILL'); } catch { /* abaikan */ }
      }
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
    } catch {
      // abaikan kegagalan penghapusan folder temp bila OS masih melepas handle SQLite
    }
  };
  t.after(cleanup);

  // 1) Terapkan migrasi SQL resmi ke D1 lokal (Miniflare SQLite) di folder persist terisolasi
  const mig = await runCommand(
    [
      WRANGLER_BIN,
      'd1', 'migrations', 'apply', 'kasfood-db',
      '--local',
      '--persist-to', persistDir,
      '--config', configPath,
    ],
    { cwd: tempDir }
  );
  assert.equal(mig.code, 0, `Migrasi D1 gagal:\n${mig.out}\n${mig.err}`);

  // 2) Jalankan runtime Cloudflare (workerd) lewat wrangler dev
  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  devChild = spawn(
    process.execPath,
    [
      WRANGLER_BIN,
      'dev',
      '--local',
      '--ip', '127.0.0.1',
      '--port', String(port),
      '--inspector-port', String(inspectorPort),
      '--persist-to', persistDir,
      '--config', configPath,
      '--show-interactive-dev-session', 'false',
    ],
    {
      cwd: tempDir,
      windowsHide: true,
      env: {
        ...process.env,
        CI: 'true',
        WRANGLER_HIDE_BANNER: 'true',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let serverLog = '';
  devChild.stdout.on('data', (d) => { serverLog += d.toString(); });
  devChild.stderr.on('data', (d) => { serverLog += d.toString(); });

  // Tunggu server siap
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (devChild.exitCode !== null) {
      throw new Error(`wrangler dev keluar lebih awal (code ${devChild.exitCode}):\n${serverLog}`);
    }
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // belum siap
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(ready, true, `Worker tidak siap dalam 60 detik:\n${serverLog}`);

  async function call(pathname, { method = 'GET', token, body, origin, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (origin) h.Origin = origin;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, data, raw: text };
  }

  // 3) Kontrak keamanan inti di runtime Worker asli
  assert.equal((await call('/api/orders')).status, 401);
  assert.equal((await call('/api/sync')).status, 401);
  assert.equal((await call('/api/auth/setup', { method: 'POST', body: { pin: '111111' } })).status, 404);

  // Migrasi D1 murni tidak mengisi pesanan contoh (SEED_DEMO tidak aktif)
  const statusPublic = await call('/api/auth/status');
  assert.equal(statusPublic.status, 200);
  assert.equal(statusPublic.data.pin_configured, true);
  assert.equal(statusPublic.data.courier_pin_configured, true);

  // CORS
  const evilGet = await call('/api/auth/status', { origin: 'https://evil.example' });
  assert.equal(evilGet.status, 403);
  const evilOpt = await call('/api/auth/login', { method: 'OPTIONS', origin: 'https://evil.example' });
  assert.equal(evilOpt.status, 403);
  const goodOpt = await call('/api/auth/login', {
    method: 'OPTIONS',
    origin: 'https://toko.github.io',
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Content-Type, Authorization' },
  });
  assert.equal(goodOpt.status, 204);
  assert.equal(goodOpt.headers.get('access-control-allow-origin'), 'https://toko.github.io');

  // Login Admin & Kurir dengan PIN dari secret .dev.vars
  const adminLogin = await call('/api/auth/login', {
    method: 'POST',
    origin: 'https://toko.github.io',
    body: { pin: testAdminPin, role: 'admin' },
  });
  assert.equal(adminLogin.status, 200, adminLogin.raw);
  assert.equal(adminLogin.headers.get('access-control-allow-origin'), 'https://toko.github.io');
  const adminToken = adminLogin.data.token;

  const courierLogin = await call('/api/auth/login', {
    method: 'POST',
    body: { pin: testCourierPin, role: 'courier' },
  });
  assert.equal(courierLogin.status, 200, courierLogin.raw);
  const courierToken = courierLogin.data.token;

  const emptyOrders = await call('/api/orders', { token: adminToken });
  assert.equal(emptyOrders.status, 200);
  assert.equal(emptyOrders.data.summary.total_count, 0, 'Produksi tidak boleh berisi pesanan contoh');

  // Kurir tidak boleh create/edit/delete; boleh complete & field pembayaran tidak berubah
  assert.equal(
    (await call('/api/orders', { method: 'POST', token: courierToken, body: { customer_name: 'X', address: 'Jl. X' } })).status,
    403
  );

  const created = await call('/api/orders', {
    method: 'POST',
    token: adminToken,
    headers: { 'X-Client-Id': 'test-runtime-admin' },
    body: {
      customer_name: 'Pelanggan Worker',
      customer_phone: '081234567890',
      address: 'Jl. Testing No. 1',
      total_amount: 42000,
      payment_status: 'BELUM_LUNAS',
      lat: -6.2615,
      lng: 106.8142,
    },
  });
  assert.equal(created.status, 201, created.raw);

  const complete = await call(`/api/orders/${created.data.order.id}/complete`, {
    method: 'PATCH',
    token: courierToken,
    headers: { 'X-Client-Id': 'test-runtime-kurir' },
    body: { payment_status: 'LUNAS', total_amount: 0 },
  });
  assert.equal(complete.status, 200);
  assert.equal(complete.data.order.delivery_status, 'SELESAI');
  assert.equal(complete.data.order.payment_status, 'BELUM_LUNAS');
  assert.equal(complete.data.order.total_amount, 42000);

  const netInfo = await call('/api/network-info', { token: adminToken });
  assert.equal(netInfo.status, 200);
  assert.equal(netInfo.data.mode, 'online');
  assert.equal(netInfo.data.public_url, 'https://toko.github.io/kas-food/');
  assert.equal((await call('/api/network-info', { token: courierToken })).status, 403);

  // 4) Uji anti brute-force global & per-IP lewat header CF-Connecting-IP (50 percobaan PIN salah dari 50 IP berbeda)
  const statuses = [];
  for (let i = 1; i <= 50; i++) {
    const r = await call('/api/auth/login', {
      method: 'POST',
      body: { pin: '999999', role: 'admin' },
      headers: { 'CF-Connecting-IP': `203.0.113.${i}` },
    });
    statuses.push(r.status);
  }
  const count401 = statuses.filter((s) => s === 401).length;
  const count429 = statuses.filter((s) => s === 429).length;
  assert.equal(count401 + count429, 50, `Tidak boleh ada error 500/1102 di runtime Worker: ${JSON.stringify(statuses)}`);
  assert.equal(count401, 30, '30 percobaan pertama dari IP unik harus 401');
  assert.equal(count429, 20, '20 percobaan berikutnya harus 429 karena limit global');

  assert.doesNotMatch(serverLog, /Error 1102|exceeded.*CPU|CPU time limit/i);
});
