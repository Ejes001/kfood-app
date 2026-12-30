# AI Context

## Ringkasan aplikasi
- **Tujuan:** aplikasi web terpadu **Admin Toko** & **Kurir** untuk KAS Food, dengan perlindungan data pelanggan (nama, nomor HP, alamat, status pembayaran) melalui autentikasi dan pembatasan akses per peran. (Sumber: `README.md`, `package.json`)
- **Stack:** Node.js **>= 22.5.0** (ESM, `"type": "module"`), JavaScript frontend statis di `public/`, backend API bersama di `shared/`, server lokal Node + SQLite (`node:sqlite`) di `server/`, entry Cloudflare Worker di `worker/`, database produksi Cloudflare D1 (migrasi SQL). (Sumber: `package.json`, `README.md`, struktur repo)
- **Mode:**
  - **Online:** frontend GitHub Pages (`public/`) + backend API/DB Cloudflare Workers + D1. Repo GitHub publik (syarat Pages gratis); yang publik hanya kode, bukan data pelanggan/PIN/secret. (Sumber: `README.md`)
  - **Lokal:** server Node.js (`server/index.js`) dengan DB SQLite lokal di folder `data/` (di-gitignore). Dapat diakses lokal/LAN; mode online juga bisa dipakai untuk akses di luar Wi-Fi. (Sumber: `README.md`)

## Cara jalanin / build / deploy
- **Prasyarat:** Node.js 22.5+; jalankan `npm install` sekali jika dependensi belum terpasang. (Sumber: `README.md`, `package.json`)
- **Lokal (dev/pakai harian):**
  - `npm start` (menjalankan `node server/index.js`) atau klik dua kali `start-lokal.bat`.
  - Buka `http://localhost:3000/#admin` (Admin) / `http://localhost:3000/#kurir` (Kurir) atau alamat LAN yang ditampilkan panel Admin. (Sumber: `package.json`, `README.md`)
  - PIN awal lokal dibuat otomatis saat pertama jalan bila belum ada; tersimpan di file lokal di folder `data/` (nama file disebut di README; isi/rahasia jangan dibaca/ditampilkan). `data/` di-gitignore. (Sumber: `README.md`, `.gitignore`)
  - Data contoh lokal opsional: `SEED_DEMO=1 npm start` (PowerShell: `$env:SEED_DEMO='1'; npm.cmd start`). Produksi tidak seed kecuali `SEED_DEMO=1` sengaja diset. (Sumber: `README.md`)
- **Worker lokal (Wrangler):**
  - Salin `.dev.vars.example` menjadi `.dev.vars` (jangan commit; `.dev.vars` di-gitignore). Pastikan `AUTH_PEPPER` minimal 32 karakter (nilai jangan ditulis di dokumen). (Sumber: `README.md`, `.gitignore`, `.dev.vars.example`)
  - `npx wrangler d1 migrations apply kasfood-db --local`
  - `npm run dev:worker` (Sumber: `README.md`, `package.json`)
- **Test:** `npm test` (`node --test test/*.test.js`). (Sumber: `package.json`, `README.md`)
- **Deploy online (otomatis, butuh interaksi akun/PIN di terminal user):** klik dua kali `deploy-online.bat` atau `npm run setup:online` / `npm run deploy:online` (menjalankan `node scripts/setup-online.mjs`). Script menyiapkan D1+migrasi, deploy Worker, mengunggah secret, push kode, mengaktifkan Pages, dan menjalankan smoke test keamanan. (Sumber: `README.md`, `package.json`, `scripts/setup-online.mjs`)
- **Update setelah deploy:**
  - Perubahan frontend/kode repo: push ke `main` → GitHub Actions (`.github/workflows/pages.yml`) deploy Pages. (Sumber: `README.md`)
  - Perubahan Worker: `npx wrangler deploy` / `npm run deploy:worker`. (Sumber: `README.md`, `package.json`)

## Arsitektur singkat
- `public/` — frontend statis untuk GitHub Pages (HTML/CSS/JS, PWA manifest, aset self-hosted).
  - `public/index.html` — shell UI + meta CSP/referrer.
  - `public/js/config.js` — `API_BASE_URL` (diisi URL Worker saat deploy; jangan taruh secret).
  - `public/js/api.js` — HTTP client (Bearer token, `credentials: 'omit'`, token per peran di localStorage).
  - `public/js/app.js` — orkestrasi UI, polling `/api/sync`, penguncian/clear data sensitif.
  - `public/js/admin.js` — view Admin (CRUD pesanan, status bayar, toko, ganti PIN, info link kurir).
  - `public/js/courier.js` — view Kurir (gate PIN, rute/peta, tandai selesai).
  - `public/js/map-loader.js`, `sound.js`, `utils.js` — dukungan peta/suara/utilitas.
  - `public/vendor/` — Leaflet & font lokal (self-hosted).
- `worker/` — `index.js` entry Cloudflare Workers (API; frontend di-host di Pages). Meneruskan request `/api/*` ke handler bersama.
- `server/` — mode lokal Node.js.
  - `index.js` — HTTP server lokal + static file + API wiring.
  - `db.js` / `d1-adapter.js` — SQLite lokal (`node:sqlite`) dan adaptor antarmuka mirip D1.
  - `auth.js`, `geo.js`, dll. — dukungan lokal.
- `shared/` — logika inti bersama Worker & server lokal.
  - `api-handler.js` — endpoint API, CORS, authz/RBAC, rate limit, sync/event, validasi.
  - `auth.js` — format/verifikasi PIN, hash PBKDF2+pepper, sesi/token, kebijakan rate limit.
  - `schema.js` — DDL/inisialisasi, seed opsional, cache init.
  - `geo.js` — utilitas geocoding/rute/matriks jarak serta resolver link Google Maps (`resolveGoogleMapsLink`): koordinat langsung / `!3d!4d` dibaca lokal; link tempat ber-ID (`!1s0x...:0x...` atau `?cid=`) diselesaikan via halaman embed (`maps.google.com/maps?cid=...&output=embed`) dengan verifikasi CID yang cocok (cache 30 menit); whitelist HTTPS host (`maps.app.goo.gl`, `goo.gl/maps`, `share.google`, `google.com`, `maps.google.com`, `google.co.id` dkk.); maks 3 redirect per tahap dengan cek whitelist tiap hop (anti-SSRF); timeout total 10 dtk; **tidak pernah** mengambil `center=` dari gambar `staticmap`.
- `migrations/` — `0001_init.sql` migrasi D1.
- `scripts/` — `setup-online.mjs` otomasi deploy online end-to-end.
- `test/` — pengujian `node:test` (`api.test.js`, `worker-runtime.test.js`, `worker-init.test.js`, `geo.test.js`, `sound.test.js`).
- `.github/workflows/pages.yml` — workflow deploy GitHub Pages (folder `public/`).
- Root: `wrangler.toml` (konfigurasi Worker/D1/vars non-secret), `.dev.vars.example` (contoh env lokal), `deploy-online.bat`, `start-lokal.bat`, `.gitignore`.

## Aturan keamanan penting
- **Deny-by-default:** endpoint data pesanan/toko/lokasi menolak anonim (`401`). Endpoint setup PIN publik lama dan SSE lama tidak dipakai (`404`). (Sumber: `README.md`, `shared/api-handler.js`)
- **Auth token:** Bearer token di header `Authorization` saja; token tidak dibaca dari query URL; tidak pakai cookie (`credentials: 'omit'`). Server menyimpan hash token sesi (SHA-256), bukan token plaintext. (Sumber: `README.md`, `shared/api-handler.js`, `public/js/api.js`)
- **RBAC Admin vs Kurir:**
  - Admin: akses penuh (CRUD pesanan, status bayar, toko, geocode, ganti PIN Admin/Kurir).
  - Kurir: baca data pengantaran terbatas + `PATCH /api/orders/:id/complete` (server mengabaikan field body selain penyelesaian pengantaran). Endpoint admin-only ditolak (`403`). (Sumber: `README.md`)
- **PIN & secret:** PIN Admin/Kurir terpisah; hash PIN `pbkdf2p$...` (HMAC-SHA256 dengan `AUTH_PEPPER` + PBKDF2-SHA256). `AUTH_PEPPER`/PIN awal adalah secret server (Worker Secret / env lokal), **tidak** disimpan di repo/DB plaintext. Secret PIN awal hanya dipakai saat hash PIN belum terisi; ganti PIN berikutnya lewat aplikasi. (Sumber: `README.md`, `shared/auth.js`, `shared/schema.js`)
- **Sesi & revokasi:** token acak; TTL Admin 12 jam, Kurir 7 hari; logout mencabut token; ganti PIN Admin mencabut sesi Admin lain; ganti PIN Kurir mencabut sesi Kurir. (Sumber: `README.md`, `shared/auth.js`)
- **Anti brute-force:** rate limit login/ganti PIN per-IP dan global (disimpan di D1/SQLite; saat lock menolak cepat), serta limit endpoint proxy peta. (Sumber: `README.md`, `shared/auth.js`)
- **CORS/headers:** allowlist origin (`ALLOWED_ORIGINS`/origin sendiri), preflight/origin jahat ditolak; tanpa `Access-Control-Allow-Credentials`; header keamanan + `Cache-Control: no-store` untuk API; CSP di server lokal dan meta CSP di `index.html`. (Sumber: `README.md`, `shared/api-handler.js`, `worker/index.js`, `server/index.js`)
- **Data minim & sinkronisasi aman:** polling `GET /api/sync` tiap 4 detik hanya saat tab visible; respons `unchanged` minim; event sync minim (tanpa nomor HP/alamat di payload event); mutasi + versi + event atomik (`db.batch`). (Sumber: `README.md`, `shared/api-handler.js`, `public/js/app.js`)
- **Jangan commit rahasia/data lokal:** `.dev.vars`, `data/`, DB lokal, log/deploy-info lokal di-ignore (`.gitignore`). Jangan pernah memasukkan PIN/token/pepper/data pelanggan ke repo atau dokumen. (Sumber: `.gitignore`, `README.md`)

## Status saat ini
- **Stabil/terlihat di repo:** mode lokal Node+SQLite; mode Worker+D1; frontend Admin/Kurir; autentikasi PIN terpisah + sesi Bearer; RBAC; polling sync; peta/rute (Leaflet self-hosted + OSRM/geo util); notifikasi suara; workflow GitHub Pages; script deploy online; suite test `node:test` (API, runtime Worker lokal, init Worker, geo, sound). (Sumber: `README.md`, `package.json`, struktur repo)
- **Bug/isu terbuka:** Belum ada bug kode terbuka yang terkonfirmasi di repo. Isu lama pembacaan link tempat POI Google Maps yang bergeser (salah baca `staticmap?center=`) dan UI Admin yang me-reset modal/peta saat parse telah diperbaiki (lihat `CHANGELOG.md` bagian `[Unreleased]`).
- **Catatan operasional:** pada sebagian jaringan data seluler (terbukti pada XL Axiata), domain `*.workers.dev` bisa bermasalah; mitigasi praktis yang terbukti berhasil di sisi perangkat adalah mengaktifkan Private DNS `one.one.one.one` di tiap HP Admin/Kurir yang terdampak. Penggunaan domain sendiri belum diputuskan/dimiliki. Endpoint `/api/parse-maps-link` hanya untuk Admin terautentikasi dengan rate limit 30 request/menit per IP.

## Keputusan penting
- **Repo publik, data tetap privat:** frontend di GitHub Pages (repo publik) tetapi data pelanggan hanya lewat API backend berautentikasi; rahasia tidak disimpan di repo. (Sumber: `README.md`)
- **Dua mode, satu logika inti:** handler/auth/schema/geo dipakai bersama (`shared/`) oleh Worker (`worker/`) dan server lokal (`server/`). (Sumber: struktur repo, `README.md`)
- **Bearer token per peran, tanpa cookie/query token:** token di header Authorization; token disimpan terpisah per peran di sisi klien; 401 membersihkan token yang relevan. (Sumber: `README.md`, `public/js/api.js`)
- **Kurir dibatasi keras di server:** complete-only untuk mutasi kurir dan field sensitif/body lain diabaikan; endpoint admin-only 403 untuk kurir. (Sumber: `README.md`, `shared/api-handler.js`)
- **PIN di-hash dengan pepper server-side:** PBKDF2+pepper; secret PIN awal hanya inisialisasi saat hash kosong; ganti PIN lewat UI/revokasi sesi. (Sumber: `README.md`, `shared/auth.js`, `shared/schema.js`)
- **Polling `/api/sync` (bukan SSE):** hemat kuota, hanya saat tab visible, respons unchanged minim, event minim PII. (Sumber: `README.md`, `public/js/app.js`, `shared/api-handler.js`)
- **Aset peta/font self-hosted:** Leaflet/font lokal di `public/vendor/`; tile peta eksternal tetap diperlukan untuk tampilan peta OSM. (Sumber: `README.md`)
- **Deploy otomatis via script:** `scripts/setup-online.mjs` + workflow Pages untuk kebutuhan setup/deploy berulang dengan minim input manual. (Sumber: `README.md`, `package.json`, `.github/workflows/pages.yml`)

## Catatan deploy
- Konfigurasi Worker/D1 ada di `wrangler.toml` (binding `DB`, migrasi D1, var non-secret seperti allowlist origin/public app URL). Nilai ID/URL spesifik lingkungan tidak disalin ke dokumen ini. (Sumber: `wrangler.toml`)
- Secret runtime (mis. `AUTH_PEPPER`, PIN awal Admin/Kurir) dikelola sebagai Worker secret / env lokal; **jangan** ditulis di repo, log, atau dokumen. (Sumber: `README.md`, `.dev.vars.example`)
- Hasil deploy lokal dapat menghasilkan file ringkasan/log lokal (nama file disebut di README/.gitignore); file-file itu mungkin berisi info lingkungan dan **tidak boleh dibaca/ditampilkan isinya** di sesi AI. (Sumber: `README.md`, `.gitignore`)
- GitHub Actions Pages memakai `vars.API_BASE_URL` (jika diset) untuk menulis `public/js/config.js` saat build; `config.js` juga bisa ditulis oleh script deploy. (Sumber: `.github/workflows/pages.yml`, `README.md`)

## Cara mulai sesi AI baru
1. Baca file ini: `docs/AI_CONTEXT.md`.
2. Baca `CHANGELOG.md` (fokus 3 entri/section terbaru).
3. Baca `docs/SESSION_HANDOFF_TEMPLATE.md` lalu minta/isi handoff sesi terakhir (jika ada).
4. Sebut tugas spesifik yang diminta (bug/fitur/deploy/docs) + file/area yang relevan.
5. Jangan membaca/menyalin file sensitif: `.dev.vars`, `data/`, `deploy-info.txt`, `data/online-result.json`, token/PIN/`AUTH_PEPPER`/kredensial.

## Pekerjaan berikutnya
- [ ] Gunakan `docs/SESSION_HANDOFF_TEMPLATE.md` di akhir setiap sesi kerja untuk meneruskan konteks.
- [ ] Opsional (jika pengguna memiliki domain sendiri nanti): sambungkan Custom Domain ke Worker `kas-food-api` agar tidak bergantung pada Private DNS untuk jaringan seluler yang memblokir `workers.dev`, lalu perbarui `API_BASE_URL` dan `ALLOWED_ORIGINS`.
- [ ] Verifikasi manual di HP Admin setiap kali fitur UI berubah (terutama alur paste link & keyboard HP).
