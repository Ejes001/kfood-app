# Kurir KAS Food v1.2

Aplikasi web terpadu **Admin Toko** & **Kurir** untuk KAS Food dengan perlindungan ketat terhadap data pelanggan (nama, nomor HP, alamat, dan status pembayaran).

Versi **1.2** mendukung dua mode yang berbagi kode API & basis keamanan yang sama:

1. **Mode Online (direkomendasikan untuk toko & kurir di luar Wi-Fi toko)**
   - **Frontend**: GitHub Pages (`public/`) — gratis, HTTPS otomatis, CDN cepat.
   - **Backend API & Database**: Cloudflare Workers (`worker/index.js`) + Cloudflare D1 (`kasfood-db`) — gratis dalam kuota harian Cloudflare (100.000 request/hari, 5 juta baris baca/hari).
   - Repo GitHub bersifat **publik** (syarat GitHub Pages gratis). Yang publik **hanya kode** — tidak ada PIN, tidak ada database pelanggan, dan tidak ada token di dalam repo.
2. **Mode Lokal (laptop/PC di toko)**
   - Server Node.js (`server/index.js`) dengan database SQLite lokal (`node:sqlite`) di folder `data/` yang tidak ikut ter-upload ke GitHub.
   - HP Kurir di Wi-Fi yang sama bisa mengakses alamat LAN laptop, atau akses lewat link online bila memakai mode online.

---

## Cara Tercepat Deploy Online (1 Kali, Otomatis)

Pastikan sudah terinstal **Node.js 22.5+** (`node -v`) dan jalankan `npm install` sekali di folder proyek ini bila belum.

Lalu **klik dua kali `deploy-online.bat`** (atau jalankan `npm run setup:online` di terminal):

Script akan memandu langkah demi langkah di terminal & browser Anda:

1. **Login GitHub** — script menjalankan `gh auth login` (mode browser: cukup salin kode 8 karakter dan klik *Authorize*).
2. **Nama repository** — tekan Enter untuk nama default `kas-food` (atau ketik nama lain).
3. **Login Cloudflare** — browser terbuka. Jika belum punya akun Cloudflare, klik **Sign up with GitHub** (gratis, tanpa kartu kredit), lalu klik **Allow** untuk Wrangler.
4. **PIN Admin & PIN Kurir awal** — diketik langsung oleh Anda di terminal dengan tampilan tersembunyi (`*`), wajib **6–8 digit angka** dan **berbeda satu sama lain**. PIN tidak pernah ditampilkan, tidak ditulis ke file, tidak menjadi argumen perintah, dan tidak pernah masuk ke git.
5. **Otomatis selesai** — script membuat database D1, menjalankan migrasi, deploy Worker `kas-food-api`, mengunggah secret (`AUTH_PEPPER`, `ADMIN_PIN`, `COURIER_PIN`), mengatur `public/js/config.js`, push kode ke GitHub, mengaktifkan GitHub Pages, menunggu build Pages selesai, lalu menjalankan **uji keamanan produksi** dan membuka halaman Admin di browser.

Hasil akhir berupa dua URL yang juga disimpan di file lokal `deploy-info.txt` dan `data/online-result.json` (keduanya di-gitignore, tidak di-push):

- **Admin Toko**: `https://<username>.github.io/<repo>/#admin`
- **HP Kurir**: `https://<username>.github.io/<repo>/#kurir`

Bagikan ke kurir cukup **URL `#kurir`** dan **PIN Kurir** (lewat WA pribadi atau lisan). Kurir bisa memakai menu browser **Add to Home Screen** agar terasa seperti aplikasi HP.

> **Mengubah kode di kemudian hari:** cukup `git add -A && git commit -m "update" && git push`. GitHub Actions (`.github/workflows/pages.yml`) otomatis memperbarui GitHub Pages. Jika mengubah kode Worker, jalankan `npx wrangler deploy` untuk memperbarui API.

---

## Model Keamanan (Mengapa Data Pelanggan Aman)

### 1. Tidak ada data pelanggan tanpa sesi (deny-by-default)
- Seluruh endpoint yang berisi pesanan, toko, atau lokasi (`/api/orders`, `/api/sync`, `/api/store`, `/api/route-geometry`, `/api/parse-maps-link`, `/api/geocode`, `/api/network-info`) menolak permintaan tanpa token dengan **`401 Unauthorized`**.
- Endpoint `/api/auth/setup` (setup PIN publik dari versi lama) **dihapus total (`404`)**. Endpoint SSE `/api/events` juga **dihapus (`404`)** sehingga tidak ada koneksi streaming tanpa header auth.
- Token **tidak pernah** dibaca dari query URL (`?token=...`) dan **tidak memakai cookie** (`credentials: 'omit'`). Hanya header `Authorization: Bearer <token>`.
- Saat halaman dibuka atau dikunci, tampilan di balik gerbang PIN tidak menyimpan data pesanan di state/DOM (`clearSensitiveData()`).

### 2. Pemisahan peran Admin vs Kurir (RBAC di server)
- **Admin**: akses penuh (tambah/edit/hapus pesanan, ubah status Lunas/Belum Lunas, atur titik toko, geocode, ganti PIN Kurir & PIN Admin).
- **Kurir**: hanya boleh:
  - `GET /api/orders`, `GET /api/sync`, `GET /api/route-geometry`, `GET /api/store` (field hash PIN tidak ikut dikirim)
  - `PATCH /api/orders/:id/complete` — **mengabaikan semua isi body**. Kurir tidak bisa mengubah status pembayaran, harga, nama, HP, atau alamat walau memaksa lewat tools API.
  - Semua endpoint lain untuk Kurir ditolak **`403 Forbidden`**.
- PIN Admin dan PIN Kurir memiliki hash terpisah di database (`admin_pin_hash` dan `courier_pin_hash`). PIN Admin tidak bisa dipakai login sebagai Kurir dan sebaliknya.
- Di browser, token disimpan terpisah per peran di `localStorage` (`kas_food_token_admin` dan `kas_food_token_courier`). Layar Admin tidak pernah memakai token Kurir; token yang ditolak server (`401`) otomatis dihapus tanpa mengganggu token peran lain yang masih valid.

### 3. Hash PIN & Secret
- PIN disimpan sebagai `pbkdf2p$10000$<salt>$<hash>`: `HMAC-SHA256(pepper, PIN)` dengan **`AUTH_PEPPER`** (secret minimal 32 karakter di Cloudflare, **tidak** disimpan di database D1) lalu **PBKDF2-SHA256 10.000 iterasi** (~2 ms CPU, hemat CPU Workers Free).
- `AUTH_PEPPER` di-generate acak 256-bit oleh script deploy. Jika database D1 bocor, penyerang tetap tidak bisa menebak hash PIN tanpa secret `AUTH_PEPPER`.
- Secret `ADMIN_PIN` & `COURIER_PIN` **hanya dipakai sekali saat mengisi hash PIN yang masih kosong** (`schema.js` mengecek `!admin_pin_hash` / `!courier_pin_hash`). Setelah PIN diganti lewat menu Admin, deploy ulang **tidak akan mereset PIN**.

### 4. Token Sesi & Revokasi
- Token sesi acak 256-bit (64 karakter hex); server hanya menyimpan **SHA-256 hash token** di tabel `sessions`.
- Masa berlaku sesi: **Admin 12 jam**, **Kurir 7 hari** (dapat di-logout kapan saja lewat tombol *Kunci / Keluar*).
- **Ganti PIN Admin** -> menghapus semua sesi Admin lain di tabel `sessions` (perangkat yang mengganti tetap masuk).
- **Ganti PIN Kurir oleh Admin** -> mencabut **semua sesi Kurir** yang sedang aktif (HP kurir lama otomatis terkunci pada sinkronisasi berikutnya).

### 5. Anti Brute-Force (tersimpan di D1, lintas server/region)
- **Per IP per peran**: 5 PIN salah dalam 5 menit -> kunci **15 menit** (HTTP `429` + header `Retry-After`). Bahkan PIN benar ditolak selama terkunci. Login sukses menghapus counter IP tersebut.
- **Global per peran (anti botnet ganti-ganti IP)**: 30 PIN salah dalam 60 detik -> kunci global **60 detik** (`429`). Saat terkunci, permintaan ditolak **tanpa menulis ke D1** dan tanpa derivasi PBKDF2 sehingga tidak memicu batas CPU Cloudflare (Error 1102) maupun menghabiskan kuota tulis harian.
- **Ganti PIN**: maksimal 5 kali salah per IP (kunci 5 menit) dan 15 kali salah global.
- **Proxy peta (`geocode`, `parse-maps-link`)**: maksimal 30 request per IP per menit.

### 6. CORS, Header Keamanan, dan Aset Lokal
- Worker hanya mengizinkan origin yang terdaftar di `ALLOWED_ORIGINS` (`https://<username>.github.io`). Origin lain mendapat **`403`** pada request biasa maupun preflight `OPTIONS`, dan tidak mendapat header `Access-Control-Allow-Origin`.
- Tidak ada `Access-Control-Allow-Credentials` (karena tidak pakai cookie).
- Header keamanan: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` untuk respons API. Server lokal juga mengirim `Content-Security-Policy` lengkap (`frame-ancestors 'none'`), dan `public/index.html` memasang meta CSP + `referrer no-referrer` untuk GitHub Pages.
- **Semua aset pihak ketiga disimpan sendiri (self-hosted)**: Leaflet 1.9.4 di `public/vendor/leaflet/` dan font Plus Jakarta Sans di `public/vendor/fonts/` — tidak ada skrip/font dari CDN pihak ketiga (cukup tile peta OpenStreetMap untuk gambar peta). Tidak ada endpoint yang mengizinkan penulisan file ke server.

### 7. Sinkronisasi Hemat Kuota & Minim Jejak PII
- Pengganti SSE: polling ringan `GET /api/sync` setiap **4 detik hanya saat tab terlihat** (`document.visibilityState === 'visible'` — berhenti otomatis saat layar HP mati / pindah aplikasi).
- Jika tidak ada perubahan, server menjawab `{ unchanged: true, ... }` tanpa daftar pesanan/nama pelanggan (respons < 150 byte).
- Event sinkronisasi (`sync_events`) hanya menyimpan ringkasan minimal (`id`, `order_code`, `customer_name`, total, status) — **tidak menyimpan nomor HP maupun alamat** di payload event. Mutasi data + kenaikan versi (`app_meta`) + penulisan event dilakukan dalam satu transaksi atomik (`db.batch`).
- Setiap tab mengirim `X-Client-Id` acak (`origin_client_id` pada event) sehingga perangkat yang baru melakukan input tidak memutar suara/toast pesanan miliknya sendiri. Saat pertama kali masuk, sinkronisasi penuh **tidak memutar suara** untuk pesanan-pesanan lama.

---

## Cara Menjalankan Mode Lokal

Klik dua kali **`start-lokal.bat`** (atau jalankan `npm start`), lalu buka `http://localhost:3000/#admin`.

Saat pertama kali dijalankan, server membuat PIN acak 8 digit yang berbeda untuk Admin dan Kurir, ditampilkan di layar dan disimpan di **`data/PIN-AWAL-LOKAL.txt`**. Folder `data/` (database SQLite, pepper lokal, file PIN awal) seluruhnya ada di `.gitignore` sehingga tidak akan pernah ter-upload ke GitHub.

- Admin laptop: `http://localhost:3000/#admin`
- Kurir satu Wi-Fi: `http://<IP-LAN-laptop>:3000/#kurir` (alamat lengkapnya juga tertera di menu **Akses HP Kurir** pada panel Admin).
- Bila memakai server lokal dari database versi lama (PIN 4–5 digit hash `scrypt`), login lama tetap diterima sekali lalu otomatis dinaikkan ke hash baru PBKDF2+pepper (segera ganti ke PIN 6–8 digit lewat menu Keamanan).
- Untuk mengisi data contoh saat demo lokal, jalankan dengan `SEED_DEMO=1 npm start` (di PowerShell: `$env:SEED_DEMO='1'; npm.cmd start`). Mode online produksi **tidak pernah** mengisi data contoh kecuali sengaja mengatur `SEED_DEMO=1`.

---

## Menjalankan & Menguji Worker Secara Lokal (Wrangler)

Untuk mencoba backend Worker di lokal sebelum deploy:

1. Salin `.dev.vars.example` menjadi `.dev.vars` (file ini otomatis di-gitignore — **jangan pernah commit `.dev.vars`**). Pastikan `AUTH_PEPPER` minimal 32 karakter.
2. Jalankan migrasi lokal: `npx wrangler d1 migrations apply kasfood-db --local`
3. Jalankan Worker lokal: `npm run dev:worker`

## Pengujian Otomatis

```bash
npm test
```

Mencakup:
- `test/api.test.js`: perlindungan 401 anonim di semua endpoint, penghapusan `/api/auth/setup`, RBAC Kurir (`403` & complete mengabaikan field curian), CORS origin jahat (`403`), brute-force per-IP & global (`429`), logout/revoke sesi, pergantian PIN Admin/Kurir & pencabutan sesi terkait, migrasi scrypt lama, `/api/sync` (`unchanged`, `origin_client_id`, minim PII, pagination `has_more`), header CSP & path traversal, serta isolasi token per peran di `public/js/api.js`.
- `test/worker-runtime.test.js`: menjalankan **Cloudflare Workers runtime asli** (`wrangler dev --local` + D1 lokal terisolasi) dan menguji PIN dari `.dev.vars`, CORS, RBAC, dan 50 brute-force dari IP berbeda (30x401 + 20x429, tanpa error CPU 1102).
- `test/worker-init.test.js`: memastikan entry `worker/index.js` tidak mengunci cache inisialisasi bila ada request sebelum secret terpasang, dan selalu memakai `env` terbaru (pepper/secret terbaru langsung aktif di isolate hangat).
- `test/geo.test.js` & `test/sound.test.js`: unit test geocoding/rute & notifikasi suara.

---

## Struktur Proyek

```
kurir-kas-food/
├── public/                  # Frontend statis yang di-deploy ke GitHub Pages
│   ├── index.html           # HTML + meta CSP (path relatif ./ agar jalan di /<repo>/)
│   ├── manifest.webmanifest # PWA manifest path relatif
│   ├── styles.css
│   ├── js/
│   │   ├── config.js        # API_BASE_URL (diisi URL Worker saat deploy)
│   │   ├── api.js           # HTTP client Bearer token & tokenStore per peran
│   │   ├── app.js           # Orkestrator UI + polling /api/sync + penguncian data
│   │   ├── admin.js         # View Admin (CRUD, pembayaran, ganti PIN, link HP Kurir)
│   │   ├── courier.js       # View Kurir (gate PIN Kurir, peta rute, complete)
│   │   └── ...
│   └── vendor/              # Leaflet & font lokal (self-hosted)
├── worker/index.js          # Entry Cloudflare Workers (API saja)
├── shared/                  # Handler API, auth, hash PIN, rate limit & skema bersama
│   ├── api-handler.js
│   ├── auth.js
│   ├── schema.js
│   └── geo.js
├── server/                  # Mode lokal Node.js + SQLite (node:sqlite)
│   ├── index.js
│   ├── db.js
│   ├── d1-adapter.js
│   └── ...
├── migrations/0001_init.sql # Migrasi resmi D1
├── scripts/setup-online.mjs # Otomatisasi deploy online end-to-end
├── deploy-online.bat        # Launcher Windows untuk deploy online (klik 2x)
├── start-lokal.bat          # Launcher Windows untuk mode lokal (klik 2x)
├── .github/workflows/pages.yml # Deploy GitHub Pages otomatis via Actions
└── wrangler.toml            # Konfigurasi Worker & binding D1 (tanpa secret)
```

## Catatan Biaya & Kuota Gratis

- **GitHub Pages**: gratis untuk repo publik.
- **Cloudflare Workers Free**: 100.000 request/hari. Dengan polling hemat (hanya saat layar terbuka, dan respons `unchanged` yang ringan), 1–5 HP kurir jauh di bawah batas ini.
- **Cloudflare D1 Free**: 5.000.000 baris baca/hari dan 100.000 baris tulis/hari. Polling tanpa perubahan hanya membaca beberapa baris kecil, dan serangan brute-force yang sedang terkunci tidak menulis ke D1 sama sekali.

## Konteks untuk Sesi AI Baru

Gunakan file dokumentasi berikut agar sesi AI baru tidak perlu membaca riwayat chat lama:

- **`docs/AI_CONTEXT.md`** — baca pertama kali. Berisi ringkasan proyek, perintah penting, arsitektur, aturan keamanan, status, dan keputusan.
- **`CHANGELOG.md`** — baca 3 entri/section terbaru untuk mengetahui perubahan/status yang sudah tercatat.
- **`docs/SESSION_HANDOFF_TEMPLATE.md`** — isi di akhir setiap sesi sebagai handoff singkat (tujuan, file berubah, verifikasi, isu terbuka, langkah berikutnya).

Panduan saat memulai sesi AI baru:
- Minta AI membaca `docs/AI_CONTEXT.md` + bagian terbaru `CHANGELOG.md`, lalu berikan tugas yang spesifik (file/area target dan hasil yang diharapkan).
- Jangan menyertakan/meminta AI membaca isi rahasia: `.dev.vars`, `data/`, `deploy-info.txt`, `data/online-result.json`, token/PIN/`AUTH_PEPPER`/kredensial.
- Jangan memasukkan data pelanggan (nama/HP/alamat/status pembayaran) ke chat atau dokumen.
