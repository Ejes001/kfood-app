#!/usr/bin/env node
/**
 * Setup & Deploy Online Kurir KAS Food v1.2
 * ----------------------------------------
 * - Frontend  -> GitHub Pages (folder public/, repo publik agar Pages gratis aktif)
 * - Backend   -> Cloudflare Workers (kas-food-api) + Cloudflare D1 (kasfood-db)
 *
 * Prinsip keamanan script:
 * 1. PIN & AUTH_PEPPER TIDAK PERNAH ditulis ke file, log, maupun argumen CLI.
 *    PIN diketik user langsung di terminal dengan tampilan tersembunyi (*),
 *    lalu dikirim ke Cloudflare lewat stdin `wrangler secret bulk` dan disimpan
 *    hanya di memori sementara untuk uji login, kemudian dihapus dari variabel.
 * 2. Tidak memakai `shell: true` saat menjalankan perintah (mencegah injeksi perintah).
 * 3. Sebelum push ke GitHub, script memastikan .dev.vars, data/, dan *.db ter-ignore
 *    serta memeriksa daftar file yang benar-benar di-stage.
 * 4. File status/log di root (deploy-*.txt/json/log) di-gitignore dan tidak berisi PIN/secret.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const LOG_PATH = path.join(ROOT_DIR, 'deploy-online.log');
const STATUS_PATH = path.join(ROOT_DIR, 'deploy-status.json');
const INFO_PATH = path.join(ROOT_DIR, 'deploy-info.txt');
const WRANGLER_JS = path.join(ROOT_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const D1_NAME = 'kasfood-db';
const WORKER_NAME = 'kas-food-api';

let currentPepper = '';
let currentAdminPin = '';
let currentCourierPin = '';
let cfAccountId = '';
let cfAuthToken = '';
const toolBinDirs = [];

// ---------------------------------------------------------------------------
// Utilitas dasar
// ---------------------------------------------------------------------------

function logLine(line = '') {
  process.stdout.write(`${line}\n`);
  try {
    fs.appendFileSync(LOG_PATH, `${sanitize(line)}\n`, 'utf8');
  } catch {
    // abaikan kegagalan tulis log
  }
}

function sanitize(text) {
  let out = String(text ?? '');
  if (currentPepper && currentPepper.length >= 16) {
    out = out.split(currentPepper).join('[REDACTED_PEPPER]');
  }
  if (cfAuthToken && cfAuthToken.length >= 16) {
    out = out.split(cfAuthToken).join('[REDACTED_CF_TOKEN]');
  }
  out = out.replace(/("pin"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED_GH_TOKEN]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]');
  out = out.replace(/\b[0-9a-f]{48,}\b/gi, '[REDACTED_HEX]');
  return out;
}

function writeStatus(step, state, message, extra = {}) {
  const payload = {
    step,
    state,
    message,
    ...extra,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.writeFileSync(STATUS_PATH, JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // abaikan
  }
}

function fail(message, err) {
  const detail = err instanceof Error ? err.message : String(err || '');
  logLine(`\n[ERROR] ${message}${detail ? ` — ${detail}` : ''}`);
  writeStatus('error', 'error', `${message}${detail ? `: ${detail}` : ''}`);
  logLine('\nTips: Kirim file deploy-online.log ini ke asisten Anda (sudah disensor otomatis dari PIN/secret) untuk dibantu.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findExecutable(name, relativeCandidates) {
  // Prioritaskan binary .exe dari kandidat yang diketahui (mis. PortableGit & gh portable),
  // lalu cari .exe di PATH, dan terakhir shim .cmd/.bat.
  for (const candidate of relativeCandidates) {
    if (candidate && fs.existsSync(candidate)) {
      toolBinDirs.push(path.dirname(candidate));
      return candidate;
    }
  }

  const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
  const pathDirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  for (const ext of exts) {
    for (const dir of pathDirs) {
      const full = path.join(dir, name + ext);
      if (fs.existsSync(full)) {
        toolBinDirs.push(dir);
        return full;
      }
    }
  }

  if (process.platform === 'win32') {
    for (const dir of pathDirs) {
      for (const ext of ['.cmd', '.bat']) {
        const full = path.join(dir, name + ext);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return name;
}

const localAppData = process.env.LOCALAPPDATA || '';
const GIT_BIN = findExecutable('git', [
  localAppData ? path.join(localAppData, 'Programs', 'kas-tools', 'PortableGit', 'cmd', 'git.exe') : '',
]);
const GH_BIN = findExecutable('gh', [
  localAppData ? path.join(localAppData, 'Programs', 'kas-tools', 'gh', 'bin', 'gh.exe') : '',
]);

/**
 * Menjalankan perintah tanpa shell.
 * mode:
 * - 'pipe': stdin diisi `input` lalu ditutup, CI=true (non-interaktif), output ditangkap & ditampilkan.
 * - 'tty':  stdin diwarisi langsung dari terminal (user bisa jawab prompt), stdout/stderr ditangkap
 *           sekaligus ditampilkan, CI tidak diset (untuk `wrangler deploy` pertama / git push).
 * - 'interactive': seluruh stdio diwarisi (login browser: gh auth login / wrangler login).
 */
function run(cmd, args, opts = {}) {
  const {
    cwd = ROOT_DIR,
    mode = 'pipe',
    input,
    env = {},
    timeoutMs = 240_000,
    allowFail = false,
    echo = true,
    shellFallback = false,
  } = opts;

  const childEnv = {
    ...process.env,
    ...(cfAccountId ? { CLOUDFLARE_ACCOUNT_ID: cfAccountId } : {}),
    ...env,
    WRANGLER_HIDE_BANNER: 'true',
    NO_COLOR: '1',
    PATH: [...toolBinDirs, process.env.PATH || ''].filter(Boolean).join(path.delimiter),
  };
  if (mode === 'pipe') {
    childEnv.CI = 'true';
    childEnv.GIT_TERMINAL_PROMPT = '0';
  } else {
    delete childEnv.CI;
    delete childEnv.CONTINUOUS_INTEGRATION;
    childEnv.GIT_TERMINAL_PROMPT = mode === 'tty' ? '0' : '1';
  }

  const safeCmdLabel = [path.basename(cmd), ...args]
    .join(' ')
    .replace(/(--body|--body-file)\s+\S+/g, '$1 [isian]');
  if (echo) {
    try {
      fs.appendFileSync(LOG_PATH, `\n$ ${safeCmdLabel}\n`, 'utf8');
    } catch {
      // abaikan
    }
  }

  return new Promise((resolve, reject) => {
    const stdio =
      mode === 'interactive'
        ? ['inherit', 'inherit', 'inherit']
        : mode === 'tty'
          ? ['inherit', 'pipe', 'pipe']
          : [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'];

    const child = spawn(cmd, args, {
      cwd,
      env: childEnv,
      shell: Boolean(shellFallback),
      windowsHide: mode !== 'interactive',
      stdio,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false, stdio: 'ignore' });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // abaikan
      }
      const msg = `Perintah melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik): ${safeCmdLabel}`;
      if (!allowFail) fail('Proses berhenti karena waktu tunggu habis.', new Error(msg));
      settled = true;
      resolve({ code: 124, stdout, stderr: `${stderr}\n${msg}`, ok: false });
    }, timeoutMs);

    const handleOut = (chunk, isErr) => {
      const text = chunk.toString();
      if (isErr) stderr += text;
      else stdout += text;
      if (echo) {
        const clean = sanitize(text);
        if (mode !== 'interactive') process.stdout.write(clean);
        try {
          fs.appendFileSync(LOG_PATH, clean, 'utf8');
        } catch {
          // abaikan
        }
      }
    };

    child.stdout?.on('data', (c) => handleOut(c, false));
    child.stderr?.on('data', (c) => handleOut(c, true));

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (!allowFail) fail(`Gagal menjalankan ${safeCmdLabel}. Pastikan alat sudah terinstal.`, err);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, ok: false });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const exitCode = code ?? 1;
      if (echo && mode !== 'interactive') process.stdout.write('\n');
      const result = { code: exitCode, stdout, stderr, ok: exitCode === 0 };
      if (!result.ok && !allowFail) {
        fail(`Perintah gagal (kode ${exitCode}): ${safeCmdLabel}`, new Error(tail(stderr || stdout, 800)));
      }
      resolve(result);
    });

    if (mode === 'pipe' && child.stdin) {
      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    }
  });
}

function tail(str, maxLen) {
  const s = sanitize(str || '').trim();
  return s.length > maxLen ? s.slice(s.length - maxLen) : s;
}

async function runNodeWrangler(args, opts = {}) {
  return run(process.execPath, [WRANGLER_JS, ...args], opts);
}

async function runGh(args, opts = {}) {
  return run(GH_BIN, args, opts);
}

async function runGit(args, opts = {}) {
  return run(GIT_BIN, args, opts);
}

// ---------------------------------------------------------------------------
// Input terminal (teks biasa & PIN tersembunyi)
// ---------------------------------------------------------------------------

async function askLine(promptText, { defaultValue = '' } = {}) {
  if (!process.stdin.isTTY) {
    fail('Script membutuhkan terminal interaktif. Jalankan dengan klik dua kali deploy-online.bat.');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    const answer = await rl.question(promptText);
    return answer.trim() || defaultValue;
  } finally {
    rl.close();
  }
}

function askHiddenDigits(promptText, { maxLen = 8 } = {}) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      fail('Input PIN tersembunyi membutuhkan terminal interaktif (jalankan lewat deploy-online.bat atau cmd/PowerShell).');
    }

    let value = '';
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const finish = (val) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      resolve(val);
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdout.write('\nDibatalkan oleh pengguna (Ctrl+C).\n');
          process.exit(130);
        } else if (ch === '\r' || ch === '\n') {
          finish(value);
          return;
        } else if (ch === '\b' || ch === '\u007f') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
        } else if (/^[0-9]$/.test(ch) && value.length < maxLen) {
          value += ch;
          stdout.write('*');
        }
        // Karakter lain (huruf, spasi, tombol panah/escape) sengaja diabaikan demi keamanan.
      }
    };

    stdin.on('data', onData);
  });
}

async function askNewPin(label) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const first = await askHiddenDigits(`${label} (6–8 digit angka, tampil sebagai *): `);
    if (!/^\d{6,8}$/.test(first)) {
      logLine('  Format salah. PIN harus 6–8 digit angka (contoh format: 6 atau 8 digit). Coba lagi.');
      continue;
    }
    const confirm = await askHiddenDigits(`Ulangi ${label} untuk konfirmasi: `);
    if (first !== confirm) {
      logLine('  PIN pertama dan konfirmasi tidak sama. Coba lagi.');
      continue;
    }
    if (first === '000000' || first === '123456') {
      logLine('  PIN terlalu mudah ditebak (000000/123456). Silakan pilih PIN lain demi keamanan data pelanggan.');
      continue;
    }
    return first;
  }
  fail('Gagal memasukkan PIN yang valid setelah 3 kali percobaan.');
}

async function confirmYesNo(promptText, defaultYes = true) {
  const suffix = defaultYes ? ' [Y/n]: ' : ' [y/N]: ';
  const ans = (await askLine(promptText + suffix)).toLowerCase();
  if (!ans) return defaultYes;
  return ans === 'y' || ans === 'ya' || ans === 'yes';
}

// ---------------------------------------------------------------------------
// Parser bantu
// ---------------------------------------------------------------------------

function extractJsonArray(text) {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end === -1 || end < start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function writeWranglerToml({ databaseId, accountId, allowedOrigins, publicAppUrl }) {
  const content = [
    `name = "${WORKER_NAME}"`,
    ...(accountId ? [`account_id = ${tomlString(accountId)}`] : []),
    'main = "worker/index.js"',
    'compatibility_date = "2026-12-01"',
    'workers_dev = true',
    'compatibility_flags = ["nodejs_compat"]',
    '',
    '[vars]',
    '# Origin frontend GitHub Pages yang boleh mengakses API (tanpa path /repo).',
    `ALLOWED_ORIGINS = ${tomlString(allowedOrigins)}`,
    '# URL lengkap aplikasi untuk ditampilkan di panel Admin -> Akses HP Kurir.',
    `PUBLIC_APP_URL = ${tomlString(publicAppUrl)}`,
    '',
    '[[d1_databases]]',
    'binding = "DB"',
    `database_name = "${D1_NAME}"`,
    `database_id = ${tomlString(databaseId)}`,
    'migrations_dir = "migrations"',
    '',
    '[observability]',
    'enabled = true',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ROOT_DIR, 'wrangler.toml'), content, 'utf8');
}

async function fetchJsonSafe(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, headers: res.headers, data, raw: text };
  } catch (err) {
    return { status: 0, headers: new Headers(), data: null, error: err.message };
  } finally {
    clearTimeout(t);
  }
}

function parseJsonObjectFromOutput(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function getCfWhoami() {
  const res = await runNodeWrangler(['whoami', '--json'], { allowFail: true, echo: false, mode: 'pipe' });
  if (!res.ok) return null;
  const data = parseJsonObjectFromOutput(res.stdout);
  if (data && data.loggedIn !== false && Array.isArray(data.accounts) && data.accounts.length > 0) {
    return data;
  }
  return null;
}

async function loadCfAuthToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const res = await runNodeWrangler(['auth', 'token', '--json'], { allowFail: true, echo: false, mode: 'pipe' });
  if (!res.ok) return '';
  const data = parseJsonObjectFromOutput(res.stdout);
  return data && typeof data.token === 'string' ? data.token : '';
}

async function cfApi(method, apiPath, body) {
  return fetchJsonSafe(
    `https://api.cloudflare.com/client/v4${apiPath}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${cfAuthToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    25_000
  );
}

function toValidSubdomain(input) {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(cleaned) ? cleaned : '';
}

function describeCfErrors(data, fallback) {
  const errs = Array.isArray(data?.errors) ? data.errors : [];
  if (!errs.length) return fallback;
  return errs.map((e) => `${e.code ? `[${e.code}] ` : ''}${e.message || ''}`).join('; ');
}

async function ensureWorkersDevSubdomain(accountId, ghUser) {
  if (!cfAuthToken) return '';

  const existing = await cfApi('GET', `/accounts/${accountId}/workers/subdomain`);
  const existingLabel = existing.data?.result?.subdomain;
  if (existing.status === 200 && existingLabel) {
    return String(existingLabel).replace(/\.workers\.dev$/i, '');
  }

  logLine('Akun Cloudflare Anda belum memiliki subdomain workers.dev (gratis, dibuat sekali).');
  logLine('Subdomain ini menjadi alamat API Anda: https://kas-food-api.<subdomain>.workers.dev');
  logLine('Bukan PIN/rahasia — pilih nama bebas (mis. nama toko Anda). Huruf kecil a-z, angka, tanda hubung.');

  let suggested = toValidSubdomain(ghUser) || `kasfood-${Math.floor(1000 + Math.random() * 9000)}`;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const label = (await askLine(`Nama subdomain workers.dev [${suggested}]: `, { defaultValue: suggested }))
      .toLowerCase()
      .replace(/\.workers\.dev$/i, '')
      .trim();
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      logLine('  Format tidak valid. Gunakan huruf kecil/angka dan tanda hubung di tengah (maks 63 karakter).');
      continue;
    }
    logLine(`Mendaftarkan subdomain ${label}.workers.dev ke akun Cloudflare Anda...`);
    const put = await cfApi('PUT', `/accounts/${accountId}/workers/subdomain`, { subdomain: label });
    const resSub = put.data?.result?.subdomain;
    if (put.status === 200 && resSub) {
      logLine(`Berhasil! Subdomain workers.dev akun Anda: ${label}.workers.dev`);
      return String(resSub).replace(/\.workers\.dev$/i, '');
    }
    const errCodes = (put.data?.errors || []).map((e) => e?.code);
    if (errCodes.includes(10031)) {
      logLine(`  Nama "${label}" sudah dipakai atau tidak tersedia. Silakan pilih nama lain.`);
      suggested = toValidSubdomain(`${label}-${Math.floor(10 + Math.random() * 89)}`) || suggested;
      continue;
    }
    logLine(`  Gagal mendaftarkan subdomain: ${describeCfErrors(put.data, `HTTP ${put.status}`)}`);
    if (errCodes.includes(10000) || put.status === 403) {
      logLine('  Token login tidak mengizinkan pendaftaran subdomain via API — kita lanjutkan lewat Wrangler.');
      return '';
    }
  }
  return '';
}

// ---------------------------------------------------------------------------
// Alur utama
// ---------------------------------------------------------------------------

async function main() {
  fs.writeFileSync(LOG_PATH, `=== Kurir KAS Food Deploy Online ${new Date().toISOString()} ===\n`, 'utf8');

  logLine('============================================================');
  logLine('  KURIR KAS FOOD v1.2 — DEPLOY ONLINE OTOMATIS');
  logLine('  Frontend: GitHub Pages  |  API & Database: Cloudflare Workers + D1');
  logLine('============================================================');
  logLine('');
  logLine('Yang akan terjadi:');
  logLine('  1. Login akun GitHub & akun Cloudflare melalui browser (gratis).');
  logLine('  2. Membuat database D1 & Worker API, memasang PIN sebagai secret rahasia.');
  logLine('  3. Mengunggah KODE aplikasi ke repo GitHub PUBLIK (tanpa PIN & tanpa data pelanggan)');
  logLine('     lalu mengaktifkan GitHub Pages.');
  logLine('  4. Menjalankan uji keamanan otomatis pada server produksi.');
  logLine('');
  writeStatus('start', 'running', 'Memulai persiapan deploy');

  // 0. Preflight
  if (!fs.existsSync(WRANGLER_JS)) {
    logLine('Paket Wrangler belum terinstal. Menjalankan npm install...');
    const npmCliJs = path.resolve(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const inst = fs.existsSync(npmCliJs)
      ? await run(process.execPath, [npmCliJs, 'install', '--no-audit', '--no-fund'], { allowFail: true })
      : await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], {
          allowFail: true,
          // Hanya dipakai sebagai fallback terakhir untuk string perintah tetap tanpa input user.
          shellFallback: true,
        });
    if (!inst.ok || !fs.existsSync(WRANGLER_JS)) {
      fail('Gagal menginstal dependensi. Jalankan "npm install" secara manual lalu ulangi.');
    }
  }

  const gitVer = await runGit(['--version'], { allowFail: true, echo: false });
  if (!gitVer.ok) fail('Git tidak ditemukan di PATH.');
  const ghVer = await runGh(['--version'], { allowFail: true, echo: false });
  if (!ghVer.ok) fail('GitHub CLI (gh) tidak ditemukan di PATH.');
  logLine(`Alat siap: ${gitVer.stdout.trim()} | gh terdeteksi.`);

  // 1. Login GitHub
  logLine('\n--- Langkah 1/8: Login GitHub ---');
  writeStatus('github-auth', 'running', 'Memeriksa login GitHub');
  let ghStatus = await runGh(['auth', 'status', '-h', 'github.com'], { allowFail: true, echo: false });
  if (!ghStatus.ok) {
    logLine('Anda belum login GitHub. Browser akan terbuka untuk otorisasi:');
    logLine('  - Catat kode 8 karakter (XXXX-XXXX) yang muncul di layar ini.');
    logLine('  - Tekan Enter bila diminta, lalu masukkan kode itu di halaman GitHub yang terbuka.');
    logLine('  - Klik "Authorize github" di browser. Kembali ke jendela ini setelah selesai.\n');
    const loginRes = await runGh(
      ['auth', 'login', '-h', 'github.com', '--git-protocol', 'https', '--web'],
      { mode: 'interactive' }
    );
    if (!loginRes.ok) fail('Login GitHub dibatalkan atau gagal.');
    ghStatus = await runGh(['auth', 'status', '-h', 'github.com'], { allowFail: true, echo: false });
    if (!ghStatus.ok) fail('Status login GitHub belum aktif setelah proses login.');
  }

  await runGh(['auth', 'setup-git', '--hostname', 'github.com'], { allowFail: true, echo: false });

  let ghUser = (await runGh(['api', 'user', '--jq', '.login'], { allowFail: true, echo: false })).stdout.trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(ghUser)) {
    ghUser = await askLine('Masukkan username GitHub Anda: ');
  }
  let ghUserId = (await runGh(['api', 'user', '--jq', '.id'], { allowFail: true, echo: false })).stdout.trim();
  logLine(`Terhubung sebagai GitHub: @${ghUser}`);

  // 2. Nama repo
  logLine('\n--- Langkah 2/8: Repository GitHub ---');
  let repoName = '';
  for (let i = 0; i < 5; i++) {
    const candidate = await askLine('Nama repository GitHub [kas-food]: ', { defaultValue: 'kas-food' });
    if (
      /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/.test(candidate) &&
      !candidate.includes('..') &&
      !candidate.endsWith('.git')
    ) {
      repoName = candidate;
      break;
    }
    logLine('  Nama repo tidak valid. Gunakan huruf/angka/tanda hubung (contoh: kas-food).');
  }
  if (!repoName) fail('Nama repository tidak valid.');

  const pagesOrigin = `https://${ghUser.toLowerCase()}.github.io`;
  const isUserRootPagesRepo = repoName.toLowerCase() === `${ghUser.toLowerCase()}.github.io`;
  const pagesBaseUrl = isUserRootPagesRepo ? `${pagesOrigin}/` : `${pagesOrigin}/${repoName}/`;
  const repoWebUrl = `https://github.com/${ghUser}/${repoName}`;

  const existingRepo = await runGh(['repo', 'view', `${ghUser}/${repoName}`, '--json', 'visibility'], {
    allowFail: true,
    echo: false,
  });
  let repoExists = existingRepo.ok;
  if (repoExists) {
    let visibility = '';
    try {
      visibility = JSON.parse(existingRepo.stdout).visibility;
    } catch {
      visibility = '';
    }
    if (visibility !== 'PUBLIC') {
      logLine(`Repo ${ghUser}/${repoName} sudah ada tetapi bersifat PRIVATE.`);
      logLine('GitHub Pages gratis hanya aktif untuk repo public. Yang publik hanya KODE (tanpa PIN & tanpa data pelanggan).');
      const makePublic = await confirmYesNo('Ubah repo tersebut menjadi PUBLIC dan lanjutkan?', false);
      if (!makePublic) fail('Deploy dibatalkan karena repo harus public untuk GitHub Pages gratis.');
      await runGh(
        ['repo', 'edit', `${ghUser}/${repoName}`, '--visibility', 'public', '--accept-visibility-change-consequences'],
        { mode: 'tty', allowFail: false }
      );
    } else {
      logLine(`Repo ${ghUser}/${repoName} sudah ada (PUBLIC) — kode akan diperbarui.`);
    }
  } else {
    logLine(`Repo publik baru akan dibuat: ${repoWebUrl}`);
    logLine('Catatan: Isi repo hanya kode aplikasi. PIN tidak disimpan di kode, data pelanggan hanya di D1.');
    const okCreate = await confirmYesNo('Lanjutkan pembuatan repo publik & deploy online?', true);
    if (!okCreate) fail('Deploy dibatalkan oleh pengguna.');
  }

  // 3. Login Cloudflare
  logLine('\n--- Langkah 3/8: Login Cloudflare ---');
  writeStatus('cloudflare-auth', 'running', 'Memeriksa login Cloudflare');
  let cfInfo = await getCfWhoami();

  if (!cfInfo) {
    logLine('Anda belum login Cloudflare. Browser akan terbuka ke halaman Cloudflare:');
    logLine('  - BELUM punya akun Cloudflare? Pilih "Sign up" -> "Sign up with GitHub" (GRATIS, tanpa kartu kredit).');
    logLine('  - Sudah punya akun? Login lalu klik "Allow" pada halaman otorisasi Wrangler.');
    logLine('  - Setelah muncul "You have granted authorization...", kembali ke jendela ini.\n');
    const cfLogin = await runNodeWrangler(['login'], { mode: 'interactive', timeoutMs: 360_000, allowFail: true });
    if (!cfLogin.ok) fail('Login Cloudflare gagal atau dibatalkan.');
    cfInfo = await getCfWhoami();
    if (!cfInfo) {
      fail('Status login Cloudflare belum terdeteksi setelah login. Coba jalankan ulang script ini.');
    }
  }

  let accountId = '';
  if (cfInfo.accounts.length === 1) {
    accountId = String(cfInfo.accounts[0].id);
    logLine(`Cloudflare terautentikasi. Akun: ${cfInfo.accounts[0].name || accountId}`);
  } else {
    logLine('Akun Cloudflare Anda memiliki beberapa account. Pilih account yang akan dipakai:');
    cfInfo.accounts.forEach((a, idx) => {
      logLine(`  ${idx + 1}. ${a.name || '(tanpa nama)'} (${a.id})`);
    });
    for (let i = 0; i < 5; i++) {
      const pick = await askLine(`Pilihan nomor account [1]: `, { defaultValue: '1' });
      const n = Number.parseInt(pick, 10);
      if (Number.isInteger(n) && n >= 1 && n <= cfInfo.accounts.length) {
        accountId = String(cfInfo.accounts[n - 1].id);
        break;
      }
      logLine('  Nomor pilihan tidak valid.');
    }
    if (!accountId) fail('Account Cloudflare belum dipilih.');
  }
  cfAccountId = accountId;
  cfAuthToken = await loadCfAuthToken();

  // 4. Database D1 + konfigurasi wrangler.toml + migrasi
  logLine('\n--- Langkah 4/8: Menyiapkan database Cloudflare D1 ---');
  writeStatus('d1', 'running', 'Menyiapkan database D1');
  let databaseId = '';
  const d1List = await runNodeWrangler(['d1', 'list', '--json'], { allowFail: true, echo: false });
  if (d1List.ok) {
    const list = extractJsonArray(d1List.stdout);
    const found = list.find((d) => d && d.name === D1_NAME);
    if (found) databaseId = String(found.uuid || found.database_id || '').trim();
  }

  if (databaseId) {
    logLine(`Menggunakan database D1 "${D1_NAME}" yang sudah ada (ID: ${databaseId}).`);
  } else {
    const created = await runNodeWrangler(['d1', 'create', D1_NAME], { allowFail: false, mode: 'tty' });
    const m = created.stdout.match(/database_id\s*=\s*"([0-9a-f-]{36})"/i) ||
      created.stdout.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
    if (!m) {
      fail('Gagal membaca database_id dari output pembuatan D1. Cek output di atas.');
    }
    databaseId = m[1] || m[0];
    logLine(`Database D1 "${D1_NAME}" berhasil dibuat (ID: ${databaseId}).`);
  }

  writeWranglerToml({
    databaseId,
    accountId,
    allowedOrigins: pagesOrigin,
    publicAppUrl: pagesBaseUrl,
  });

  logLine('Menjalankan migrasi skema database ke D1 produksi...');
  await runNodeWrangler(['d1', 'migrations', 'apply', D1_NAME, '--remote', '--force'], {
    mode: 'tty',
    allowFail: false,
    timeoutMs: 300_000,
  });

  // 5. PIN & Secrets — diunggah SEBELUM deploy agar Worker pertama yang live langsung punya semua secret
  logLine('\n--- Langkah 5/8: PIN Rahasia & Secret Keamanan ---');
  writeStatus('secrets', 'running', 'Menyiapkan secret & PIN');

  // Cek langsung ke D1 apakah hash PIN sudah pernah dibuat (aman diulang / idempoten)
  let alreadyPinConfigured = false;
  const pinCheckRes = await runNodeWrangler(
    [
      'd1', 'execute', D1_NAME, '--remote', '--json',
      '--command',
      "SELECT (admin_pin_hash IS NOT NULL AND admin_pin_hash != '') AS admin_set, (courier_pin_hash IS NOT NULL AND courier_pin_hash != '') AS courier_set FROM store_settings WHERE id = 1",
    ],
    { allowFail: true, echo: false, mode: 'pipe' }
  );
  if (pinCheckRes.ok) {
    const arr = extractJsonArray(pinCheckRes.stdout);
    const row = Array.isArray(arr) ? arr[0]?.results?.[0] : null;
    if (row) {
      alreadyPinConfigured = Number(row.admin_set) === 1 && Number(row.courier_set) === 1;
    }
  }

  if (alreadyPinConfigured) {
    logLine('PIN pada database ini sudah pernah dibuat sebelumnya.');
    logLine('Secret AUTH_PEPPER & PIN lama TIDAK diubah agar hash PIN yang tersimpan tetap cocok.');
    logLine('Untuk mengubah PIN, login ke menu Admin lalu buka "Keamanan, Suara & Ganti PIN".');
    const testLoginAnyway = await confirmYesNo('Uji login produksi menggunakan PIN yang saat ini berlaku?', true);
    if (testLoginAnyway) {
      currentAdminPin = await askHiddenDigits('Ketik PIN ADMIN yang sedang berlaku (untuk uji login saja): ');
      currentCourierPin = await askHiddenDigits('Ketik PIN KURIR yang sedang berlaku (untuk uji login saja): ');
    }
  } else {
    currentPepper = crypto.randomBytes(32).toString('hex'); // 64 karakter hex acak
    logLine('PIN tidak pernah ditulis ke file atau GitHub. Ketik langsung di bawah ini (tampil sebagai *):');
    logLine('PIN Admin dan PIN Kurir WAJIB BERBEDA agar pembatasan hak akses Kurir berarti.');
    for (let i = 0; i < 5; i++) {
      currentAdminPin = await askNewPin('PIN ADMIN baru');
      currentCourierPin = await askNewPin('PIN KURIR baru');
      if (currentAdminPin !== currentCourierPin) break;
      logLine('  PIN Admin dan PIN Kurir tidak boleh sama! Silakan masukkan ulang keduanya.\n');
      currentAdminPin = '';
      currentCourierPin = '';
      if (i === 4) fail('PIN Admin dan Kurir selalu sama setelah beberapa percobaan.');
    }

    let secretsPayload = JSON.stringify({
      AUTH_PEPPER: currentPepper,
      ADMIN_PIN: currentAdminPin,
      COURIER_PIN: currentCourierPin,
    });

    logLine('Mengunggah 3 secret (AUTH_PEPPER, ADMIN_PIN, COURIER_PIN) ke Cloudflare Workers via stdin...');
    await runNodeWrangler(['secret', 'bulk'], {
      input: secretsPayload,
      mode: 'pipe',
      allowFail: false,
      timeoutMs: 180_000,
    });
    secretsPayload = '';
    logLine('Secret berhasil diunggah ke Cloudflare (tersimpan terenkripsi di sisi Cloudflare).');
    currentPepper = '';
  }

  // 6. Pastikan subdomain workers.dev tersedia, lalu deploy Worker
  logLine('\n--- Langkah 6/8: Deploy Cloudflare Worker ---');
  writeStatus('worker-deploy', 'running', 'Deploy Worker ke Cloudflare');

  const subdomainLabel = await ensureWorkersDevSubdomain(accountId, ghUser);
  cfAuthToken = ''; // Token Cloudflare sudah selesai dipakai di API, hapus dari memori segera.

  logLine('Menjalankan wrangler deploy...');
  let deployRes = await runNodeWrangler(['deploy'], { mode: 'pipe', allowFail: true, timeoutMs: 300_000 });
  if (!deployRes.ok) {
    logLine('Deploy non-interaktif belum berhasil — menjalankan deploy interaktif penuh agar Anda bisa menjawab prompt Cloudflare langsung.');
    deployRes = await runNodeWrangler(['deploy'], { mode: 'interactive', allowFail: true, timeoutMs: 360_000 });
  }
  if (!deployRes.ok) {
    fail('Deploy Worker gagal. Periksa pesan di atas (mis. kapasitas/akun Cloudflare).');
  }

  const verifyWorkerHealth = async (url) => {
    for (let i = 0; i < 40; i++) {
      const h = await fetchJsonSafe(`${url}/api/health`, {}, 10_000);
      if (h.status === 200 && h.data?.ok === true) return true;
      await sleep(3000);
    }
    return false;
  };

  let workerUrl = '';
  const tryCandidate = async (candidate) => {
    if (!candidate || !/^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(candidate)) return false;
    const clean = candidate.replace(/\/+$/, '');
    if (await verifyWorkerHealth(clean)) {
      workerUrl = clean;
      return true;
    }
    return false;
  };

  if (subdomainLabel) {
    await tryCandidate(`https://${WORKER_NAME}.${subdomainLabel}.workers.dev`);
  }

  if (!workerUrl && deployRes.stdout) {
    const combinedDeployOut = `${deployRes.stdout}\n${deployRes.stderr}`;
    const urlMatches = combinedDeployOut.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/gi) || [];
    for (const m of urlMatches.reverse()) {
      if (await tryCandidate(m)) break;
    }
  }

  for (let attempt = 0; !workerUrl && attempt < 3; attempt++) {
    const inputUrl = (
      await askLine('Ketik/paste URL Worker atau subdomain workers.dev yang tampil di atas (contoh kas-food-api.namaku.workers.dev): ')
    )
      .trim()
      .replace(/\/+$/, '')
      .replace(/^https?:\/\//i, '');
    const candidate = /^https?:\/\//i.test(inputUrl)
      ? inputUrl
      : inputUrl.includes('.workers.dev')
        ? `https://${inputUrl}`
        : `https://${WORKER_NAME}.${inputUrl}.workers.dev`;
    if (!(await tryCandidate(candidate))) {
      logLine('  URL tersebut belum merespons /api/health (HTTP 200). Periksa lagi URL-nya.');
    }
  }

  if (!workerUrl) {
    fail('URL Worker produksi tidak dapat diverifikasi (/api/health tidak merespons 200).');
  }
  logLine(`Worker API online & terverifikasi di: ${workerUrl}`);

  // Pastikan PIN Admin & Kurir sudah ter-inisialisasi dari secret ke hash DB
  let pinStatusOk = false;
  for (let i = 0; i < 12; i++) {
    const st = await fetchJsonSafe(`${workerUrl}/api/auth/status`);
    if (st.status === 200 && st.data?.pin_configured && st.data?.courier_pin_configured) {
      pinStatusOk = true;
      break;
    }
    await sleep(1500);
  }
  if (!pinStatusOk) {
    fail('Worker online tetapi PIN Admin/Kurir belum ter-inisialisasi di database. Cek secret ADMIN_PIN/COURIER_PIN di dashboard Cloudflare.');
  }
  logLine('PIN Admin & PIN Kurir terverifikasi sudah aktif di database produksi.');

  // 7. Siapkan file config frontend & push ke GitHub
  logLine('\n--- Langkah 7/8: Push kode ke GitHub & aktifkan GitHub Pages ---');
  writeStatus('git-push', 'running', 'Menyiapkan git dan mengunggah kode');

  fs.writeFileSync(
    path.join(ROOT_DIR, 'public', 'js', 'config.js'),
    [
      '// URL dasar API backend.',
      '// Diisi otomatis oleh script deploy online / GitHub Actions (vars.API_BASE_URL).',
      '// JANGAN pernah menaruh PIN atau secret di file ini (file publik).',
      `export const API_BASE_URL = ${JSON.stringify(workerUrl)};`,
      '',
    ].join('\n'),
    'utf8'
  );

  // Inisialisasi git lokal & cek ignore keamanan
  const isGitRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
  if (!isGitRepo) {
    await runGit(['init'], { allowFail: false, echo: false });
  }
  await runGit(['branch', '-M', 'main'], { allowFail: true, echo: false });
  await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { allowFail: true, echo: false });

  for (const probe of ['.dev.vars', 'data/kasfood.db']) {
    const chk = await runGit(['check-ignore', '-q', probe], { allowFail: true, echo: false });
    if (!chk.ok) {
      fail(`KEAMANAN: File sensitif "${probe}" tidak ter-ignore oleh .gitignore. Push dibatalkan demi keamanan.`);
    }
  }

  const userNameCfg = await runGit(['config', 'user.name'], { allowFail: true, echo: false });
  if (!userNameCfg.stdout.trim()) {
    await runGit(['config', '--local', 'user.name', ghUser], { allowFail: true, echo: false });
  }
  const userEmailCfg = await runGit(['config', 'user.email'], { allowFail: true, echo: false });
  if (!userEmailCfg.stdout.trim()) {
    const email = ghUserId ? `${ghUserId}+${ghUser}@users.noreply.github.com` : `${ghUser}@users.noreply.github.com`;
    await runGit(['config', '--local', 'user.email', email], { allowFail: true, echo: false });
  }

  await runGit(['add', '-A'], { allowFail: false, echo: false });
  const stagedRes = await runGit(['diff', '--cached', '--name-only'], { allowFail: false, echo: false });
  const stagedFiles = stagedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const file of stagedFiles) {
    const normalized = file.replace(/\\/g, '/');
    const isBadVars = normalized.startsWith('.dev.vars') && normalized !== '.dev.vars.example';
    const isBadData =
      normalized.startsWith('data/') ||
      normalized.startsWith('.wrangler/') ||
      /\.(db|sqlite3?)(-wal|-shm)?$/i.test(normalized) ||
      ['deploy-online.log', 'deploy-status.json', 'deploy-info.txt'].includes(normalized);
    if (isBadVars || isBadData) {
      fail(`KEAMANAN: File sensitif "${normalized}" terdeteksi masuk ke staged git. Push dibatalkan.`);
    }
  }
  logLine(`Pemeriksaan keamanan file lulus: ${stagedFiles.length} file kode siap di-push (tanpa rahasia/data lokal).`);

  const diffQuiet = await runGit(['diff', '--cached', '--quiet'], { allowFail: true, echo: false });
  if (diffQuiet.code !== 0) {
    await runGit(['commit', '-m', 'Kurir KAS Food v1.2 — GitHub Pages + Cloudflare Workers/D1'], {
      allowFail: false,
      echo: false,
    });
  }

  const remoteUrl = `https://github.com/${ghUser}/${repoName}.git`;
  if (!repoExists) {
    await runGh(['repo', 'create', `${ghUser}/${repoName}`, '--public'], { mode: 'tty', allowFail: false });
    repoExists = true;
  }

  const originUrl = await runGit(['remote', 'get-url', 'origin'], { allowFail: true, echo: false });
  if (!originUrl.ok || !originUrl.stdout.trim()) {
    await runGit(['remote', 'add', 'origin', remoteUrl], { allowFail: false, echo: false });
  } else {
    await runGit(['remote', 'set-url', 'origin', remoteUrl], { allowFail: false, echo: false });
  }

  await runGh(['auth', 'setup-git', '--hostname', 'github.com'], { allowFail: true, echo: false });

  let pushRes = await runGit(['push', '-u', 'origin', 'main'], { mode: 'tty', allowFail: true, timeoutMs: 240_000 });
  if (!pushRes.ok && /non-fast-forward|fetch first|rejected/i.test(pushRes.stderr + pushRes.stdout)) {
    logLine('Branch remote sudah memiliki commit awal. Mencoba menggabungkan (rebase)...');
    const pull = await runGit(['pull', 'origin', 'main', '--rebase', '--allow-unrelated-histories', '--no-edit'], {
      mode: 'pipe',
      allowFail: true,
    });
    if (!pull.ok) {
      await runGit(['rebase', '--abort'], { allowFail: true, echo: false });
      fail('Tidak bisa menggabungkan dengan isi repo lama. Gunakan nama repository baru yang masih kosong.');
    }
    pushRes = await runGit(['push', '-u', 'origin', 'main'], { mode: 'tty', allowFail: true, timeoutMs: 240_000 });
  }
  if (!pushRes.ok) {
    fail('git push ke GitHub gagal. Periksa izin akun GitHub Anda pada output di atas.');
  }

  const headSha = (await runGit(['rev-parse', 'HEAD'], { echo: false })).stdout.trim();

  // Aktifkan GitHub Pages dengan build_type = workflow (Actions)
  writeStatus('pages', 'running', 'Mengaktifkan GitHub Pages');
  let pagesApi = await runGh(['api', `repos/${ghUser}/${repoName}/pages`], { allowFail: true, echo: false });
  if (pagesApi.ok) {
    let buildType = '';
    try {
      buildType = JSON.parse(pagesApi.stdout).build_type;
    } catch {
      buildType = '';
    }
    if (buildType !== 'workflow') {
      await runGh(['api', '-X', 'PUT', `repos/${ghUser}/${repoName}/pages`, '-f', 'build_type=workflow'], {
        allowFail: true,
        echo: false,
      });
    }
  } else {
    const postPages = await runGh(
      ['api', '-X', 'POST', `repos/${ghUser}/${repoName}/pages`, '-f', 'build_type=workflow'],
      { allowFail: true, echo: false }
    );
    if (!postPages.ok) {
      await runGh(
        [
          'api', '-X', 'POST', `repos/${ghUser}/${repoName}/pages`,
          '-f', 'build_type=workflow', '-F', 'source[branch]=main', '-F', 'source[path]=/',
        ],
        { allowFail: true, echo: false }
      );
    }
  }

  // Simpan juga sebagai repository Actions variable agar konsisten bila workflow dipicu ulang
  await runGh(['variable', 'set', 'API_BASE_URL', '--body', workerUrl, '--repo', `${ghUser}/${repoName}`], {
    allowFail: true,
    echo: false,
  });

  // Cari & tunggu workflow Pages yang berjalan untuk commit ini
  logLine('Menunggu GitHub Actions membangun & menerbitkan GitHub Pages...');
  let runId = '';
  const findRunDeadline = Date.now() + 90_000;
  let manualTriggered = false;
  while (Date.now() < findRunDeadline) {
    const runsRes = await runGh(
      [
        'api',
        `repos/${ghUser}/${repoName}/actions/runs?per_page=10`,
        '--jq',
        '.workflow_runs[] | select(.name == "Deploy GitHub Pages") | [.id, .head_sha, .status, .conclusion] | @tsv',
      ],
      { allowFail: true, echo: false }
    );
    if (runsRes.ok && runsRes.stdout.trim()) {
      const lines = runsRes.stdout.trim().split(/\r?\n/);
      const exact = lines.find((l) => l.split('\t')[1] === headSha);
      const chosen = exact || lines[0];
      if (chosen) {
        runId = chosen.split('\t')[0].trim();
        if (runId) break;
      }
    }
    if (!manualTriggered && Date.now() > findRunDeadline - 45_000) {
      manualTriggered = true;
      await runGh(['workflow', 'run', 'pages.yml', '--ref', 'main'], { allowFail: true, echo: false });
    }
    await sleep(5000);
  }

  let pagesWorkflowOk = false;
  if (runId) {
    for (let attempt = 1; attempt <= 2 && !pagesWorkflowOk; attempt++) {
      const pollDeadline = Date.now() + 5 * 60_000;
      let conclusion = '';
      let status = '';
      while (Date.now() < pollDeadline) {
        const view = await runGh(
          ['api', `repos/${ghUser}/${repoName}/actions/runs/${runId}`, '--jq', '[.status, (.conclusion // "")] | @tsv'],
          { allowFail: true, echo: false }
        );
        const parts = (view.stdout || '').trim().split(/\s+/);
        status = parts[0] || '';
        conclusion = parts[1] || '';
        if (status === 'completed') break;
        await sleep(6000);
      }
      logLine(`Status workflow Pages: ${status} ${conclusion} (run ID ${runId})`);
      pagesWorkflowOk = status === 'completed' && conclusion === 'success';
      if (!pagesWorkflowOk && attempt === 1) {
        // Pastikan build_type = workflow lalu jalankan ulang sekali
        await runGh(['api', '-X', 'PUT', `repos/${ghUser}/${repoName}/pages`, '-f', 'build_type=workflow'], {
          allowFail: true,
          echo: false,
        });
        const rerun = await runGh(['run', 'rerun', runId, '--repo', `${ghUser}/${repoName}`], {
          allowFail: true,
          echo: false,
        });
        if (!rerun.ok) {
          await runGh(['workflow', 'run', 'pages.yml', '--ref', 'main'], { allowFail: true, echo: false });
        }
        await sleep(10_000);
        // Cari run terbaru bila rerun via workflow_dispatch membuat run baru
        const latest = await runGh(
          [
            'api',
            `repos/${ghUser}/${repoName}/actions/runs?per_page=5`,
            '--jq',
            '.workflow_runs[] | select(.name == "Deploy GitHub Pages") | .id',
          ],
          { allowFail: true, echo: false }
        );
        const firstId = (latest.stdout || '').split(/\r?\n/)[0].trim();
        if (firstId) runId = firstId;
      }
    }
  }

  if (!pagesWorkflowOk) {
    logLine('PERINGATAN: Workflow Pages belum terkonfirmasi sukses otomatis.');
    logLine(`Cek di ${repoWebUrl}/actions — atau buka Settings -> Pages -> Build and deployment -> Source: GitHub Actions.`);
    logLine('Script tetap melanjutkan uji API produksi; URL GitHub Pages mungkin aktif beberapa menit lagi.');
  }

  // 8. Smoke test keamanan produksi
  logLine('\n--- Langkah 8/8: Uji keamanan server produksi ---');
  writeStatus('smoke-test', 'running', 'Menjalankan uji keamanan produksi', { workerUrl, pagesBaseUrl });

  const originHeaders = { Origin: pagesOrigin };
  const jsonHeaders = { 'Content-Type': 'application/json', Origin: pagesOrigin };

  const anonOrders = await fetchJsonSafe(`${workerUrl}/api/orders`, { headers: originHeaders });
  const anonSync = await fetchJsonSafe(`${workerUrl}/api/sync`, { headers: originHeaders });
  const anonSetup = await fetchJsonSafe(`${workerUrl}/api/auth/setup`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ pin: '999999' }),
  });
  const goodCors = await fetchJsonSafe(`${workerUrl}/api/auth/status`, { headers: originHeaders });
  const evilCors = await fetchJsonSafe(`${workerUrl}/api/auth/status`, {
    headers: { Origin: 'https://evil.example.com' },
  });
  const evilPreflight = await fetchJsonSafe(`${workerUrl}/api/auth/login`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'POST' },
  });

  const checks = [
    [anonOrders.status === 401, `Anonim GET /api/orders ditolak (HTTP ${anonOrders.status})`],
    [anonSync.status === 401, `Anonim GET /api/sync ditolak (HTTP ${anonSync.status})`],
    [anonSetup.status === 404, `Endpoint setup PIN publik dihapus (HTTP ${anonSetup.status})`],
    [
      goodCors.status === 200 && goodCors.headers.get('access-control-allow-origin') === pagesOrigin,
      `CORS mengizinkan origin GitHub Pages Anda (${pagesOrigin})`,
    ],
    [evilCors.status === 403, `CORS menolak origin luar (HTTP ${evilCors.status})`],
    [evilPreflight.status === 403, `Preflight CORS origin jahat ditolak (HTTP ${evilPreflight.status})`],
  ];

  let failedChecks = checks.filter(([ok]) => !ok).map(([, label]) => label);
  for (const [, label] of checks) {
    const ok = !failedChecks.includes(label);
    logLine(`  ${ok ? 'LULUS' : 'GAGAL'}: ${label}`);
  }

  if (currentAdminPin && currentCourierPin) {
    // Uji Admin
    const adminLogin = await fetchJsonSafe(`${workerUrl}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ pin: currentAdminPin, role: 'admin' }),
    });
    if (adminLogin.status === 200 && adminLogin.data?.token) {
      logLine('  LULUS: Login Admin dengan PIN produksi berhasil.');
      const aTok = adminLogin.data.token;
      const authH = { ...originHeaders, Authorization: `Bearer ${aTok}` };

      const syncAdmin = await fetchJsonSafe(`${workerUrl}/api/sync`, { headers: authH });
      const totalOrders = Number(syncAdmin.data?.summary?.total_count ?? -1);
      logLine(
        syncAdmin.status === 200 && totalOrders === 0
          ? '  LULUS: Database produksi bersih (0 pesanan contoh/demo).'
          : `  INFO: Sync Admin HTTP ${syncAdmin.status}, jumlah pesanan di DB: ${totalOrders}`
      );

      await fetchJsonSafe(`${workerUrl}/api/auth/logout`, { method: 'POST', headers: authH });
      const afterLogout = await fetchJsonSafe(`${workerUrl}/api/orders`, { headers: authH });
      logLine(
        afterLogout.status === 401
          ? '  LULUS: Token langsung tidak berlaku setelah logout (tercabut di server).'
          : `  GAGAL: Token masih dipakai setelah logout (HTTP ${afterLogout.status})`
      );
      if (afterLogout.status !== 401) failedChecks.push('Revokasi token saat logout tidak berjalan');
    } else {
      failedChecks.push(`Login Admin produksi gagal (HTTP ${adminLogin.status})`);
      logLine(`  GAGAL: Login Admin produksi (HTTP ${adminLogin.status}).`);
    }

    // Uji Kurir
    const courierLogin = await fetchJsonSafe(`${workerUrl}/api/auth/login`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ pin: currentCourierPin, role: 'courier' }),
    });
    if (courierLogin.status === 200 && courierLogin.data?.token) {
      logLine('  LULUS: Login Kurir dengan PIN Kurir berhasil.');
      const cTok = courierLogin.data.token;
      const cAuth = { ...originHeaders, Authorization: `Bearer ${cTok}` };
      const forbiddenCreate = await fetchJsonSafe(`${workerUrl}/api/orders`, {
        method: 'POST',
        headers: { ...cAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ customer_name: 'Tes', address: 'Tes', total_amount: 1000 }),
      });
      logLine(
        forbiddenCreate.status === 403
          ? '  LULUS: Kurir ditolak (403) saat mencoba membuat/mengubah data pesanan.'
          : `  GAGAL: Kurir bisa membuat pesanan (HTTP ${forbiddenCreate.status})`
      );
      if (forbiddenCreate.status !== 403) failedChecks.push('RBAC Kurir tidak menolak POST /api/orders');
      await fetchJsonSafe(`${workerUrl}/api/auth/logout`, { method: 'POST', headers: cAuth });
    } else {
      failedChecks.push(`Login Kurir produksi gagal (HTTP ${courierLogin.status})`);
      logLine(`  GAGAL: Login Kurir produksi (HTTP ${courierLogin.status}).`);
    }
  }

  // Hapus referensi PIN & pepper dari memori sesegera mungkin
  currentAdminPin = '';
  currentCourierPin = '';
  currentPepper = '';

  if (failedChecks.length > 0) {
    fail(`Beberapa uji keamanan produksi gagal: ${failedChecks.join('; ')}`);
  }

  // Tunggu halaman GitHub Pages dapat diakses publik (propagasi CDN)
  logLine('Memeriksa ketersediaan halaman GitHub Pages publik...');
  let pagesLive = false;
  for (let i = 0; i < 45; i++) {
    const pageRes = await fetchJsonSafe(pagesBaseUrl, { headers: { 'Cache-Control': 'no-cache' } }, 10_000);
    if (pageRes.status === 200 && typeof pageRes.raw === 'string' && pageRes.raw.includes('KAS Food')) {
      pagesLive = true;
      break;
    }
    await sleep(4000);
  }

  let configJsOk = false;
  if (pagesLive) {
    const cfgRes = await fetchJsonSafe(`${pagesBaseUrl}js/config.js?t=${Date.now()}`, {}, 10_000);
    configJsOk = cfgRes.status === 200 && String(cfgRes.raw).includes(workerUrl);
  }

  const adminUrl = `${pagesBaseUrl}#admin`;
  const courierUrl = `${pagesBaseUrl}#kurir`;

  const summaryText = [
    '============================================================',
    '  BERHASIL! KURIR KAS FOOD ONLINE SUDAH SIAP DIPAKAI',
    '============================================================',
    `  URL Admin Toko (untuk pemilik) : ${adminUrl}`,
    `  URL HP Kurir (untuk kurir)     : ${courierUrl}`,
    `  Alamat website (utama)         : ${pagesBaseUrl}`,
    `  API Worker                     : ${workerUrl}`,
    `  Repository GitHub (kode)       : ${repoWebUrl}`,
    '------------------------------------------------------------',
    `  Status GitHub Pages live       : ${pagesLive ? 'AKTIF & 200 OK' : 'Menunggu propagasi (cek dalam 1-5 menit)'}`,
    `  Frontend menunjuk API benar    : ${configJsOk ? 'YA' : 'BELUM TERVERIFIKASI (cek vars.API_BASE_URL / config.js)'}`,
    `  Uji keamanan produksi          : SEMUA LULUS`,
    '============================================================',
    '  Keamanan:',
    '  - Tanpa PIN, tidak ada satu pun nama/no HP/alamat pesanan yang bisa dibaca.',
    '  - Kurir hanya bisa melihat rute & menandai Selesai Diantar (tidak bisa mengubah',
    '    pembayaran, harga, atau data pelanggan).',
    '  - Database online mulai kosong (tanpa pesanan contoh).',
    '  - Ganti PIN kapan saja lewat menu Admin -> "Keamanan, Suara & Ganti PIN".',
    '------------------------------------------------------------',
    '  Bagikan ke kurir: URL HP Kurir + PIN Kurir (lewat pesan pribadi/lisan,',
    '  jangan letakkan PIN di repo atau grup umum).',
    '============================================================',
  ].join('\n');

  fs.writeFileSync(
    INFO_PATH,
    [
      summaryText,
      '',
      `Waktu deploy: ${new Date().toLocaleString('id-ID')}`,
      '',
    ].join('\n'),
    'utf8'
  );

  // Ringkasan mesin-baca di folder data/ (sudah di-gitignore, tanpa PIN/secret)
  try {
    fs.mkdirSync(path.join(ROOT_DIR, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(ROOT_DIR, 'data', 'online-result.json'),
      JSON.stringify(
        {
          siteUrl: pagesBaseUrl,
          adminUrl,
          courierUrl,
          workerUrl,
          repoUrl: repoWebUrl,
          databaseId,
          pagesStatus: pagesLive ? (configJsOk ? 'live-config-ok' : 'live-config-pending') : 'pending-propagation',
          pagesLive,
          configJsOk,
          smokeOk: true,
          finishedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // abaikan bila tidak bisa menulis file ringkasan tambahan
  }

  logLine(`\n${summaryText}\n`);
  writeStatus('done', pagesLive && configJsOk ? 'success' : 'partial', 'Deploy selesai', {
    adminUrl,
    courierUrl,
    pagesBaseUrl,
    pagesLive,
    configJsOk,
    workerUrl,
    repoWebUrl,
  });

  // Buka URL Admin di browser default pengguna (tanpa shell agar karakter # aman)
  if (pagesLive) {
    try {
      const opener = spawn('rundll32', ['url.dll,FileProtocolHandler', adminUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      opener.unref();
    } catch {
      // pengguna bisa membuka URL manual
    }
  }

  logLine('Detail URL juga disimpan di file deploy-info.txt (tidak ikut ter-push ke GitHub).');
}

main().catch((err) => {
  fail('Terjadi kesalahan tak terduga saat proses deploy.', err);
});
