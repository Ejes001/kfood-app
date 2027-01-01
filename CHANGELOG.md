# Changelog

Semua perubahan penting pada proyek ini dicatat di file ini.

Format mengikuti prinsip [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) (ringkas).
Tanggal rilis yang tidak dapat dipastikan dari sumber repo ditandai **Belum dikonfirmasi**.

## [Unreleased]

### Added
- **Posisi Kurir Live di Admin** (ringan, tanpa polling baru): Kurir (opt-in, bisa dimatikan) membagikan lat/lng/akurasi hanya saat tab aktif & ada antrean, dengan `watchPosition` akurasi rendah (hemat baterai), throttle kirim 12 dtk / gerak >=12 m / keep-alive 45 dtk. Server menyimpan **1 baris overwrite** (`courier_live_location`, tanpa riwayat, tanpa data pelanggan), throttle tulis 10 dtk, RBAC ketat (`POST/DELETE` hanya Kurir; Admin hanya baca lewat `/api/sync`). Admin melihat chip status + peta/marker "Fokus ke Kurir" (stale >90 dtk, kedaluwarsa >30 mnt). Migrasi `migrations/0002_courier_live.sql` + auto-create idempoten di `shared/schema.js`.
- Ketahanan sinyal untuk Kurir (`public/js/offline-queue.js`, `public/sw.js`): aksi "Selesai Diantar" yang gagal karena jaringan masuk antrean lokal (hanya ID/kode/waktu/error, **tanpa data pelanggan**), dikirim ulang otomatis saat sinyal kembali atau lewat tombol "Coba Kirim Ulang", dengan badge status di header antrean & kartu. Service Worker meng-cache **hanya shell statis**; `/api/*` dan header `Authorization` tidak pernah di-cache.
- Tombol **"Cek Koneksi"** di header yang memanggil `/api/health` (publik) untuk membedakan internet/server terputus vs sesi PIN terkunci.
- Asistensi navigasi Kurir: tombol **"Lanjut ke #berikutnya"** (arah dari posisi HP ke stop berikutnya + menyorot kartu & getar), tombol **Telepon** (`tel:`), 3 template WA cepat (*Sedang menuju / Sudah tiba / Konfirmasi COD*), serta opsi **Layar Tetap Menyala** (Wake Lock, bisa dimatikan) dan getar saat pesanan baru masuk.
- Test regresi `test/courier-offline.test.js` (antrean/offline/SW/navigasi) dan `test/courier-live.test.js` + `test/courier-live-api.test.js` (filter hemat kirim, RBAC/throttle/stale/migrasi live).
- Dokumentasi konteks untuk sesi AI baru: `docs/AI_CONTEXT.md`, `docs/SESSION_HANDOFF_TEMPLATE.md`, dan pembaruan panduan di `README.md`.
- Dukungan resolusi link tempat (POI) ber-ID (`!1s0x<hi>:0x<lo>` dan parameter `?cid=`) melalui halaman embed publik Google Maps (`cid` + `output=embed`) dengan **verifikasi CID balik yang wajib sama** dan cache 30 menit (`shared/geo.js`).
- Dukungan host HTTPS resmi `share.google`, `google.co.id`, `www.google.co.id`, dan `maps.google.co.id` pada resolver link Maps.
- Test regresi pembacaan link Maps untuk kasus POI tanpa `!3d!4d`, prioritas CID di atas viewport `@`, penolakan CID tidak cocok, penolakan `staticmap center`, host baru, dan halaman consent (`test/geo.test.js`).

### Changed
- `public/js/app.js`: sinkronisasi sukses dan event `online` memicu pengiriman ulang antrean Kurir; pesanan baru di tab Kurir memicu getar; pendaftaran Service Worker shell saat HTTPS/localhost.

### Changed
- Timeout total resolusi link Google Maps diubah menjadi 10 detik (sebelumnya 5 detik per respons); klien `api.parseMapsLink` memiliki batas tunggu 20 detik.
- Fallback pembacaan HTML (`extractFromHtmlSnippet`) kini **hanya** membaca `<link rel="canonical">` / `og:url` yang mengandung pin presisi (`!3d!4d` atau parameter koordinat numerik), bukan teks bebas/viewport sembarangan.
- Input `share.google/...` tanpa skema otomatis dinormalisasi menjadi HTTPS; URL panjang tempat yang sudah membawa `!3d!4d` atau parameter koordinat numerik diselesaikan lokal tanpa request jaringan.

### Fixed
- Posisi live Kurir tidak pernah masuk ke Admin (**"Kurir belum berbagi posisi"**): `public/js/courier-live.js` membaca `coords.lat`/`coords.lng`, padahal Geolocation API browser memberi `coords.latitude`/`coords.longitude`, sehingga koordinat selalu `NaN` dan `POST /api/courier/location` tidak pernah terkirim. Ditambahkan keep-alive timer yang mengirim ulang posisi terakhir saat HP diam (selama tab Kurir terbuka & ada pesanan aktif), status tombol yang jujur (`Mengirim`, `Menunggu GPS`, `Menunggu Pesanan`, `Gagal Kirim`, `Izin Ditolak`, `Mati`), sinkronisasi tab Admin memakai token Admin agar `courier_live` disertakan server, dan cache SW dinaikkan ke `kas-food-shell-v3`.
- Peta Leaflet menampilkan gambar **"Access blocked / not following the tile usage policy of OpenStreetMap … 403"** (di Chrome/Edge laptop): disebabkan `<meta name="referrer" content="no-referrer">` yang menghapus header HTTP `Referer` (dilarang Tile Usage Policy OSM), URL subdomain lama `{s}.tile.openstreetmap.org`, dan atribusi tanpa tautan lisensi. Semua peta (rute Kurir, picker order/toko Admin, peta posisi Kurir live) kini memakai `addOsmTileLayer()` terpusat di `public/js/map-loader.js` (URL kanonis `https://tile.openstreetmap.org/{z}/{x}/{y}.png`, `referrerPolicy: 'strict-origin-when-cross-origin'` khusus tile, atribusi lengkap), meta referrer `strict-origin-when-cross-origin` (hanya origin, tanpa path/hash), request API tetap `referrerPolicy: 'no-referrer'`, CSP `img-src` mengizinkan host kanonis, dan cache Service Worker dinaikkan ke `kas-food-shell-v3`. Regresi diuji di `test/osm-tiles.test.js`.
- Memperbaiki titik link tempat (POI) yang **bergeser ±1–2 km** atau salah lokasi karena parser sebelumnya menangkap `center=`/`ll=` dari URL gambar `staticmap` (pusat peta bawaan berdasarkan lokasi server) atau viewport kamera. Pembacaan `center=`/`ll=` dari gambar/HTML generik kini dihapus; bila titik tidak dapat dipastikan, API mengembalikan pesan gagal yang jelas (`422`) alih-alih menebak titik salah.
- Prioritas pada URL tempat ber-CID: koordinat pin presisi (`!3d!4d`/param numerik) → CID via embed (lebih akurat daripada viewport kamera `/@`) → fallback viewport hanya bila CID embed gagal pada URL final.
- Redirect ke `consent.google.com` tetap tidak diikuti (anti-SSRF) tetapi kini menampilkan pesan penjelasan yang ramah bagi Admin.
- Tampilan Admin (`public/js/admin.js`) saat mengambil titik pesanan/toko tidak lagi membangun ulang seluruh modal & peta (`render({ forceFull: true })` dihapus dari alur parse): keyboard/fokus HP tetap aman, peta tidak ter-reset, marker digeser langsung ke titik hasil.
- Auto-parse saat paste kini membaca isi input aktual setelah ditempel (tidak hanya `clipboardData` yang kadang kosong di keyboard HP), plus dukungan baca otomatis saat input link lengkap diketik manual lalu berpindah fokus (`change`).
- Ditambahkan pesan status/error tetap di bawah kolom link (`#order-maps-feedback`, `#store-maps-feedback`), proteksi respons basi (request lama tidak menimpa link yang lebih baru), dan proteksi request ganda untuk input yang sama saat masih berjalan (menghemat kuota rate limit 30/menit).
- Pesan error timeout jaringan di `public/js/api.js` kini membedakan waktu tunggu habis dengan kegagalan koneksi umum.

### Known Issues
- Pada jaringan data seluler tertentu (mis. XL Axiata), akses langsung ke `*.workers.dev` bisa gagal; mitigasi perangkat adalah mengaktifkan Private DNS (mis. `one.one.one.one`) di tiap HP yang terdampak. Detail domain sendiri masih opsi ke depan.
- Link label/pin pribadi yang privat di akun Google atau link tanpa Place ID/koordinat sama sekali tetap tidak dapat dibaca otomatis; gunakan Dropped pin, salin koordinat angka, atau bagikan ulang dari Google Maps.

## [1.2.0] - Belum dikonfirmasi

Ringkasan berdasarkan `README.md` dan `package.json` (faktual, tingkat tinggi).

### Added
- Mode online: frontend GitHub Pages (`public/`) + backend Cloudflare Workers + D1. (Sumber: `README.md`)
- Mode lokal: server Node.js + SQLite lokal (`node:sqlite`) di folder `data/` (gitignored). (Sumber: `README.md`)
- Autentikasi PIN terpisah Admin/Kurir dengan token sesi Bearer (hash token di server), tanpa cookie/query token. (Sumber: `README.md`)
- RBAC server-side: Admin akses penuh; Kurir terbatas (baca data pengantaran + aksi selesai pengantaran; field sensitif tidak bisa diubah oleh Kurir). (Sumber: `README.md`)
- Perlindungan keamanan: deny-by-default untuk endpoint data, rate limit/brute-force, CORS allowlist, header keamanan/CSP, aset self-hosted. (Sumber: `README.md`)
- Sinkronisasi data via polling `/api/sync` (hemat kuota, respons `unchanged` minim, event minim PII). (Sumber: `README.md`)
- Script otomasi deploy online (`scripts/setup-online.mjs`, `deploy-online.bat`) dan workflow GitHub Pages (`.github/workflows/pages.yml`). (Sumber: `README.md`, `package.json`)
- Suite pengujian otomatis `node --test` untuk API, runtime Worker lokal, inisialisasi Worker, geo, dan sound. (Sumber: `README.md`, `package.json`)

### Changed
- Belum dikonfirmasi (tidak ada riwayat changelog sebelumnya di repo).

### Fixed
- Belum dikonfirmasi (tidak ada riwayat bugfix terdokumentasi di repo; jangan mengarang).

### Known Issues
- Belum dikonfirmasi.