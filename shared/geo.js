/**
 * Perhitungan jarak Haversine, parsing & resolver link Google Maps (Opsi A),
 * Rute Optimasi Berantai berbasis jarak jalan raya OSRM (fallback Haversine),
 * geometri polyline rute jalan, dan proxy pencarian alamat Nominatim.
 */

export const ALLOWED_MAPS_HOSTS = new Set([
  'maps.app.goo.gl',
  'goo.gl',
  'share.google',
  'www.google.com',
  'google.com',
  'maps.google.com',
  'www.google.co.id',
  'google.co.id',
  'maps.google.co.id',
]);

const SHORTLINK_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl', 'share.google']);
const PLACE_HEX_ID_RE = /!1s0x([0-9a-f]{1,16}):0x([0-9a-f]{1,16})/i;
const EMBED_ENTITY_RE = /\["(0x[0-9a-f]+:0x[0-9a-f]+)",\s*"((?:[^"\\]|\\.)*)",\s*\[(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\],\s*"(\d+)"\]/g;

const MAX_REDIRECTS = 3;
const MAPS_RESOLVE_TIMEOUT_MS = 10000;
const MAPS_BODY_MAX_BYTES = 256 * 1024;
const MAPS_PLACE_CACHE_TTL_MS = 30 * 60 * 1000;
const OSRM_TIMEOUT_MS = 6000;
const ROUTE_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_OSRM_STOPS = 60;
const MAX_CACHE_SIZE = 100;
const OSRM_BASE_URL = 'https://router.project-osrm.org';

const geocodeCache = new Map();
const routeMatrixCache = new Map();
const routeGeometryCache = new Map();
const mapsPlaceCache = new Map();

export class MapsLinkError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function clearGeoCaches() {
  geocodeCache.clear();
  routeMatrixCache.clear();
  routeGeometryCache.clear();
  mapsPlaceCache.clear();
}

function setBoundedCache(map, key, value) {
  if (map.size >= MAX_CACHE_SIZE) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, { value, savedAt: Date.now() });
}

function getFreshCache(map, key, ttlMs) {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.savedAt > ttlMs) {
    map.delete(key);
    return undefined;
  }
  return entry.value;
}

export function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function roundCoord(value) {
  return Number(value.toFixed(6));
}

function toCoordResult(latRaw, lngRaw, source) {
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!isValidCoord(lat, lng)) return null;
  return { lat: roundCoord(lat), lng: roundCoord(lng), source };
}

export function isAllowedMapsUrl(urlObj) {
  if (!(urlObj instanceof URL)) return false;
  if (urlObj.protocol !== 'https:') return false;
  const host = urlObj.hostname.toLowerCase();
  if (!ALLOWED_MAPS_HOSTS.has(host)) return false;
  if (host === 'goo.gl' && !urlObj.pathname.startsWith('/maps')) {
    return false;
  }
  return true;
}

function normalizeCandidateUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return text;
  if (/^(?:maps\.app\.goo\.gl|goo\.gl\/maps|share\.google|www\.google\.com\/maps|google\.com\/maps|maps\.google\.com|www\.google\.co\.id\/maps|google\.co\.id\/maps|maps\.google\.co\.id)\b/i.test(text)) {
    return `https://${text}`;
  }
  return text;
}

function parseCoordPairText(value, source) {
  if (!value) return null;
  const decoded = String(value).trim();
  // Mendukung "-6.2615, 106.8142", "loc:-6.2615,106.8142", "-6.2615,106.8142 (Nama Tempat)"
  const match = decoded.match(/^(?:loc:\s*)?(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)(?:\s|\(|$)/i);
  if (match) {
    return toCoordResult(match[1], match[2], source);
  }
  return null;
}

function extractFromUrlString(urlStr, source = 'url') {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  if (!isAllowedMapsUrl(urlObj)) {
    return null;
  }

  const href = urlObj.toString();
  let decodedHref = href;
  try {
    decodedHref = decodeURIComponent(href);
  } catch {
    // gunakan href mentah jika decoding gagal
  }

  // Prioritas 1: Pin presisi URL Place (!3dlat!4dlng)
  const pinMatches = [...decodedHref.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
  if (pinMatches.length > 0) {
    const last = pinMatches[pinMatches.length - 1];
    const parsed = toCoordResult(last[1], last[2], source);
    if (parsed) return parsed;
  }

  // Prioritas 2: Parameter URL resmi Google Maps
  const paramKeys = ['q', 'query', 'destination', 'll', 'center'];
  for (const key of paramKeys) {
    const val = urlObj.searchParams.get(key);
    const parsed = parseCoordPairText(val, source);
    if (parsed) return parsed;
  }

  // Prioritas 3: Viewport URL (/@lat,lng,zoom)
  const viewportMatch = decodedHref.match(/\/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,|\/|$)/);
  if (viewportMatch) {
    return toCoordResult(viewportMatch[1], viewportMatch[2], source);
  }

  return null;
}

/**
 * Ekstraksi cadangan dari HTML halaman tempat yang benar-benar server-rendered.
 * HANYA membaca URL canonical / og:url resmi Google Maps — TIDAK PERNAH membaca
 * `center=` pada gambar staticmap (pusat peta bawaan berdasarkan IP server, bukan lokasi tempat).
 */
function extractFromHtmlSnippet(html) {
  if (!html) return null;
  const text = String(html);
  const metaMatches = [
    ...text.matchAll(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/gi),
    ...text.matchAll(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/gi),
    ...text.matchAll(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/gi),
    ...text.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/gi),
  ];
  for (const m of metaMatches) {
    const rawUrl = m[1].replace(/&amp;/g, '&');
    // Jangan terima viewport /@ saja dari canonical (bisa bukan posisi pin).
    let hasPin = /!3d-?\d/i.test(rawUrl) || /[?&](?:q|query|destination|ll|center)=-?\d/i.test(rawUrl);
    if (!hasPin) {
      try {
        hasPin = /!3d-?\d/i.test(decodeURIComponent(rawUrl));
      } catch {
        // biarkan hasPin apa adanya
      }
    }
    if (!hasPin) continue;
    const parsed = extractFromUrlString(rawUrl, 'shortlink');
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Mengambil CID numerik Google Maps (1..2^64-1) dari parameter ?cid= atau dari
 * pasangan hex !1s0x<hi>:0x<lo> pada data URL tempat. Hanya menerima host HTTPS resmi.
 */
function extractCidFromUrlString(urlStr) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return null;
  }
  if (!isAllowedMapsUrl(urlObj)) return null;

  const cidParam = urlObj.searchParams.get('cid');
  if (cidParam && /^\d{1,20}$/.test(cidParam)) {
    try {
      const cidVal = BigInt(cidParam);
      if (cidVal > 0n && cidVal <= 18446744073709551615n) return cidVal.toString();
    } catch {
      return null;
    }
  }

  let href = urlObj.toString();
  try {
    href = decodeURIComponent(href);
  } catch {
    // gunakan href mentah
  }
  const hexMatch = href.match(PLACE_HEX_ID_RE);
  if (hexMatch) {
    try {
      const cidVal = BigInt(`0x${hexMatch[2]}`);
      if (cidVal > 0n) return cidVal.toString();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Ekstrak koordinat entitas dari data terstruktur `initEmbed([...])` halaman embed.
 * Hanya menerima entitas yang CID-nya PERSIS sama dengan CID yang diminta,
 * sehingga hasil pencarian ganda / default viewport tidak pernah terambil.
 */
function extractFromEmbedHtml(html, expectedCid) {
  if (!html || !String(html).includes('initEmbed')) return null;
  const text = String(html);
  EMBED_ENTITY_RE.lastIndex = 0;
  for (const m of text.matchAll(EMBED_ENTITY_RE)) {
    if (m[5] !== expectedCid) continue;
    const parsed = toCoordResult(m[3], m[4], 'place');
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Ekstraksi lokal koordinat dari teks koordinat langsung atau URL panjang Google Maps.
 * Tidak melakukan request jaringan.
 * Urutan prioritas:
 * 1. !3dlat!4dlng pada URL Google Maps
 * 2. Koordinat langsung (-6.2615, 106.8142 atau -6.2615 106.8142)
 * 3. Parameter URL (?q=, &query=, &destination=, &ll=, &center=) pada host resmi
 * 4. Viewport URL (/@lat,lng) pada host resmi
 */
export function extractCoordsFromMapsInput(raw) {
  const input = String(raw || '').trim();
  if (!input) return null;

  // Koordinat langsung (diizinkan memakai koma atau spasi, opsional dalam kurung)
  const unwrapped = input.replace(/^\((.*)\)$/, '$1').trim();
  if (!/https?:\/\//i.test(unwrapped) && !/google|goo\.gl/i.test(unwrapped)) {
    const directMatch = unwrapped.match(/^(-?\d+(?:\.\d+)?)\s*(?:,|\s+)\s*(-?\d+(?:\.\d+)?)$/);
    if (directMatch) {
      return toCoordResult(directMatch[1], directMatch[2], 'direct');
    }
    return null;
  }

  // Jika input memuat URL (atau potongan teks yang berisi link Google Maps)
  const candidate = normalizeCandidateUrl(input);
  const urlMatch = candidate.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    return extractFromUrlString(urlMatch[0], 'url');
  }

  return null;
}

async function readLimitedText(res, maxBytes = MAPS_BODY_MAX_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let result = '';

  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.byteLength + bytesRead > maxBytes
        ? value.subarray(0, maxBytes - bytesRead)
        : value;
      bytesRead += chunk.byteLength;
      result += decoder.decode(chunk, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // abaikan
    }
  }
}

async function safeCancelBody(res) {
  try {
    if (res?.body && typeof res.body.cancel === 'function') await res.body.cancel();
  } catch {
    // abaikan
  }
}

/**
 * Melakukan satu rangkaian fetch HTTPS manual dengan whitelist host ketat di setiap hop.
 * `inspectUrl(urlStr)` (sinkron, opsional) dapat mengembalikan objek untuk menghentikan
 * loop lebih awal (mis. { coords } atau { cid }). Mengembalikan { early } atau { response }.
 */
async function fetchMapsFlow(startUrl, { fetchImpl, signal }, inspectUrl) {
  let currentUrl = new URL(startUrl).toString();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': 'KurirKASFood/1.2 (+https://github.com)',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
    });

    // Jika mock/redirect otomatis sudah mengisi res.url
    if (res.url && res.url !== currentUrl) {
      let autoUrl;
      try {
        autoUrl = new URL(res.url);
      } catch {
        await safeCancelBody(res);
        throw new MapsLinkError(400, 'URL Google Maps hasil pengalihan tidak valid.');
      }
      if (!isAllowedMapsUrl(autoUrl)) {
        await safeCancelBody(res);
        throw new MapsLinkError(
          400,
          'Redirect menuju alamat di luar host resmi HTTPS Google Maps dan ditolak demi keamanan.'
        );
      }
      if (typeof inspectUrl === 'function') {
        const early = inspectUrl(autoUrl.toString());
        if (early) {
          await safeCancelBody(res);
          return { early };
        }
      }
      currentUrl = autoUrl.toString();
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await safeCancelBody(res);
      if (!location) {
        throw new MapsLinkError(422, 'Redirect Google Maps tidak memiliki alamat tujuan.');
      }

      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new MapsLinkError(400, 'Alamat redirect Google Maps tidak valid.');
      }

      if (!isAllowedMapsUrl(nextUrl)) {
        if (nextUrl.hostname.toLowerCase() === 'consent.google.com') {
          throw new MapsLinkError(
            422,
            'Google menampilkan halaman persetujuan/consent ke server sehingga titik belum dapat dibaca otomatis. Coba lagi sebentar lagi, bagikan lewat Dropped pin, atau salin koordinat angka.'
          );
        }
        throw new MapsLinkError(
          400,
          'Redirect menuju alamat di luar host resmi HTTPS Google Maps dan ditolak demi keamanan.'
        );
      }

      if (typeof inspectUrl === 'function') {
        const early = inspectUrl(nextUrl.toString());
        if (early) return { early };
      }

      if (hop === MAX_REDIRECTS) {
        throw new MapsLinkError(422, 'Terlalu banyak pengalihan (maksimal 3 redirect).');
      }

      currentUrl = nextUrl.toString();
      continue;
    }

    if (res.status >= 200 && res.status < 300) {
      return { response: res, finalUrl: currentUrl };
    }

    await safeCancelBody(res);
    throw new MapsLinkError(502, `Google Maps merespons dengan status HTTP ${res.status}.`);
  }

  throw new MapsLinkError(422, 'Terlalu banyak pengalihan link Google Maps.');
}

/**
 * Menyelesaikan CID tempat (angka desimal) menjadi koordinat pin presisi lewat
 * halaman embed publik Google Maps, dengan verifikasi CID balik yang wajib sama.
 */
async function resolveCidViaEmbed(cid, { fetchImpl, signal }) {
  const cacheKey = `cid:${cid}`;
  const cached = getFreshCache(mapsPlaceCache, cacheKey, MAPS_PLACE_CACHE_TTL_MS);
  if (cached) return { ...cached, source: 'place' };

  const embedStart = `https://maps.google.com/maps?cid=${encodeURIComponent(cid)}&output=embed`;
  const { response } = await fetchMapsFlow(embedStart, { fetchImpl, signal }, null);
  const html = await readLimitedText(response);
  const parsed = extractFromEmbedHtml(html, cid);
  if (!parsed) {
    throw new MapsLinkError(
      422,
      'Koordinat tempat (Place ID) belum dapat dibaca dari Google Maps. Coba bagikan ulang lewat Dropped pin atau salin koordinat angka.'
    );
  }
  setBoundedCache(mapsPlaceCache, cacheKey, parsed);
  return { ...parsed, source: 'place' };
}

async function runMapsWithTimeout(fn) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MAPS_RESOLVE_TIMEOUT_MS);
  try {
    return await fn(controller.signal);
  } catch (err) {
    if (err instanceof MapsLinkError) throw err;
    if (err?.name === 'AbortError') {
      throw new MapsLinkError(
        504,
        'Waktu habis saat membaca link Google Maps (timeout 10 detik). Coba lagi atau tempel koordinat angka.'
      );
    }
    throw new MapsLinkError(
      502,
      'Gagal membuka link Google Maps. Pastikan internet aktif atau tempel koordinat angka langsung.'
    );
  } finally {
    clearTimeout(timeout);
  }
}

function inspectPlaceCandidateUrl(candidateUrl) {
  let host = '';
  try {
    host = new URL(candidateUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  let decoded = candidateUrl;
  try {
    decoded = decodeURIComponent(candidateUrl);
  } catch {
    // gunakan mentah
  }
  const hasPrecisePin =
    /!3d-?\d+(?:\.\d+)?!4d-?\d+(?:\.\d+)?/i.test(decoded) ||
    /[?&](?:q|query|destination|ll|center)=-?\d/i.test(candidateUrl);
  if (hasPrecisePin) {
    const pinCoords = extractFromUrlString(candidateUrl, 'shortlink');
    if (pinCoords) return { coords: pinCoords };
  }
  // Pada URL tempat final (bukan shortener), CID menunjuk entitas pin yang presisi
  // dan lebih akurat daripada viewport kamera /@... yang bisa bergeser.
  if (!SHORTLINK_HOSTS.has(host)) {
    const cid = extractCidFromUrlString(candidateUrl);
    if (cid) return { cid };
  }
  const fromUrl = extractFromUrlString(candidateUrl, 'shortlink');
  if (fromUrl) return { coords: fromUrl };
  return null;
}

/**
 * Mengurai koordinat langsung, URL panjang Google Maps, atau mengikuti redirect
 * link pendek resmi Google Maps (HTTPS only, whitelist host, maks 3 redirect per tahap,
 * timeout total 10 detik). Link tempat ber-Place-ID (tanpa !3d!4d) diselesaikan via CID embed
 * yang terverifikasi, bukan menebak dari pusat peta default.
 */
export async function resolveGoogleMapsLink(raw, { fetchImpl = fetch } = {}) {
  const input = String(raw || '').trim();
  if (!input) {
    throw new MapsLinkError(400, 'Tempel koordinat atau link Google Maps terlebih dahulu.');
  }

  // 1. Koordinat langsung (tanpa URL) selalu diselesaikan lokal.
  const directCoord = extractCoordsFromMapsInput(input);
  if (directCoord && directCoord.source === 'direct') return directCoord;

  // 2. Pastikan URL valid & berada pada whitelist HTTPS Google Maps.
  const normalized = normalizeCandidateUrl(input);
  const urlMatch = normalized.match(/https?:\/\/[^\s"'<>]+/i);
  if (!urlMatch) {
    throw new MapsLinkError(
      400,
      'Format tidak dikenali. Gunakan koordinat (contoh: -6.2615, 106.8142) atau link HTTPS resmi Google Maps.'
    );
  }

  let initialUrl;
  try {
    initialUrl = new URL(urlMatch[0]);
  } catch {
    throw new MapsLinkError(400, 'URL Google Maps tidak valid.');
  }

  if (!isAllowedMapsUrl(initialUrl)) {
    throw new MapsLinkError(
      400,
      'Hanya link HTTPS resmi Google Maps (maps.app.goo.gl, share.google, google.com/maps) yang diizinkan.'
    );
  }

  // 3. Koordinat pin eksplisit di URL (!3d!4d atau ?q= angka) -> langsung lokal tanpa jaringan.
  const local = extractCoordsFromMapsInput(input);
  let decodedForCheck = input;
  try {
    decodedForCheck = decodeURIComponent(input);
  } catch {
    // gunakan input mentah
  }
  const hasInlinePinCoords =
    /!3d-?\d+(?:\.\d+)?!4d-?\d+(?:\.\d+)?/i.test(decodedForCheck) ||
    /[?&](?:q|query|destination|ll|center)=-?\d/i.test(input);
  if (local && hasInlinePinCoords) return local;

  return runMapsWithTimeout(async (signal) => {
    const fetchOpts = { fetchImpl, signal };

    // URL panjang tempat final yang membawa CID (dan tanpa koordinat pin presisi di teks URL):
    // langsung selesaikan via CID embed tanpa mengunduh shell HTML besar.
    if (initialUrl && !SHORTLINK_HOSTS.has(initialUrl.hostname.toLowerCase())) {
      const initialCid = extractCidFromUrlString(initialUrl.toString());
      if (initialCid) {
        try {
          return await resolveCidViaEmbed(initialCid, fetchOpts);
        } catch (err) {
          if (local) return local; // fallback viewport @ bila CID embed gagal
          throw err;
        }
      }
    }

    if (local) return local;

    const outcome = await fetchMapsFlow(initialUrl.toString(), fetchOpts, inspectPlaceCandidateUrl);
    if (outcome.early) {
      if (outcome.early.coords) return outcome.early.coords;
      if (outcome.early.cid) return await resolveCidViaEmbed(outcome.early.cid, fetchOpts);
    }

    // Halaman 200 langsung: cek CID di URL final, lalu fallback canonical/og:url saja.
    const finalUrlStr = outcome.finalUrl || outcome.response?.url || initialUrl.toString();
    const finalCid = extractCidFromUrlString(finalUrlStr);
    if (finalCid && !SHORTLINK_HOSTS.has(new URL(finalUrlStr).hostname.toLowerCase())) {
      return await resolveCidViaEmbed(finalCid, fetchOpts);
    }

    const body = await readLimitedText(outcome.response);
    const fromHtml = extractFromHtmlSnippet(body);
    if (fromHtml) return fromHtml;
    throw new MapsLinkError(
      422,
      'Koordinat tidak ditemukan di dalam link tersebut. Coba bagikan pin lokasi (Dropped pin) atau salin koordinat angka dari Google Maps.'
    );
  });
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function partitionOrders(orders) {
  const active = [];
  const completed = [];

  for (const order of orders) {
    if (order.delivery_status === 'SELESAI') {
      completed.push(order);
    } else {
      active.push(order);
    }
  }

  const withCoords = [];
  const withoutCoords = [];

  for (const order of active) {
    if (isValidCoord(order.lat, order.lng)) {
      withCoords.push(order);
    } else {
      withoutCoords.push({
        ...order,
        route_order: null,
        leg_km: null,
        cumulative_km: null,
        distance_from_store_km: null,
        eta_min: null,
        from_label: null,
        distance_source: null,
      });
    }
  }

  return { withCoords, withoutCoords, completed };
}

function decorateCompletedOrders(origin, completed) {
  const sorted = [...completed].sort((a, b) => {
    const tA = a.delivered_at || a.updated_at || '';
    const tB = b.delivered_at || b.updated_at || '';
    if (tA !== tB) return tB.localeCompare(tA);
    return b.id - a.id;
  });

  return sorted.map((order) => ({
    ...order,
    route_order: null,
    leg_km: null,
    cumulative_km: null,
    distance_from_store_km: isValidCoord(order.lat, order.lng)
      ? Number(haversineKm(origin.lat, origin.lng, order.lat, order.lng).toFixed(2))
      : null,
    eta_min: null,
    from_label: null,
  }));
}

/**
 * Rute Optimasi Berantai (Nearest Neighbor) sinkron berbasis jarak garis lurus (Haversine).
 * Dipertahankan untuk kompatibilitas mundur dan fallback offline.
 */
export function buildRoutedOrders(origin, orders) {
  const { withCoords, withoutCoords, completed } = partitionOrders(orders);

  const routedActive = [];
  const remaining = [...withCoords];
  let current = { lat: origin.lat, lng: origin.lng, label: 'Toko' };
  let cumulativeKm = 0;
  let lastEtaMin = 0;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const d = haversineKm(current.lat, current.lng, candidate.lat, candidate.lng);
      if (d < bestDist || (d === bestDist && candidate.id < remaining[bestIdx].id)) {
        bestDist = d;
        bestIdx = i;
      }
    }

    const next = remaining.splice(bestIdx, 1)[0];
    cumulativeKm += bestDist;
    const fromStore = haversineKm(origin.lat, origin.lng, next.lat, next.lng);
    const stepNum = routedActive.length + 1;
    // Estimasi motor kota rata-rata ~25 km/jam (2.4 mnt/km) + 2 mnt serah terima per stop
    const etaMin = Math.max(2, Math.round(cumulativeKm * 2.4 + stepNum * 2));
    lastEtaMin = etaMin;

    routedActive.push({
      ...next,
      route_order: stepNum,
      leg_km: Number(bestDist.toFixed(2)),
      cumulative_km: Number(cumulativeKm.toFixed(2)),
      distance_from_store_km: Number(fromStore.toFixed(2)),
      eta_min: etaMin,
      from_label: current.label,
      distance_source: 'straight',
    });

    current = {
      lat: next.lat,
      lng: next.lng,
      label: `#${stepNum}`,
    };
  }

  return {
    active: [...routedActive, ...withoutCoords],
    completed: decorateCompletedOrders(origin, completed),
    total_route_km: Number(cumulativeKm.toFixed(2)),
    total_route_min: lastEtaMin,
    distance_source: 'straight',
  };
}

function buildMatrixCacheKey(origin, sortedStops) {
  const originPart = `${roundCoord(origin.lat)},${roundCoord(origin.lng)}`;
  const stopsPart = sortedStops
    .map((o) => `${o.id}:${roundCoord(o.lat)},${roundCoord(o.lng)}`)
    .join(';');
  return `${originPart}|${stopsPart}`;
}

function validateMatrix(matrix, expectedSize) {
  if (!matrix || !Array.isArray(matrix.distances) || !Array.isArray(matrix.durations)) {
    return false;
  }
  if (matrix.distances.length !== expectedSize || matrix.durations.length !== expectedSize) {
    return false;
  }
  for (let i = 0; i < expectedSize; i++) {
    const dRow = matrix.distances[i];
    const tRow = matrix.durations[i];
    if (!Array.isArray(dRow) || dRow.length !== expectedSize) return false;
    if (!Array.isArray(tRow) || tRow.length !== expectedSize) return false;
    for (let j = 0; j < expectedSize; j++) {
      if (typeof dRow[j] !== 'number' || !Number.isFinite(dRow[j])) return false;
      if (typeof tRow[j] !== 'number' || !Number.isFinite(tRow[j])) return false;
    }
  }
  return true;
}

async function fetchOsrmTableMatrix(points, { fetchImpl = fetch } = {}) {
  const coordsParam = points.map((p) => `${roundCoord(p.lng)},${roundCoord(p.lat)}`).join(';');
  const url = `${OSRM_BASE_URL}/table/v1/driving/${coordsParam}?annotations=distance,duration`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);

  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'KurirKASFood/1.2 (+https://github.com)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`OSRM table HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data?.code !== 'Ok' || !validateMatrix(data, points.length)) {
      throw new Error('Respons matriks OSRM tidak valid.');
    }
    return {
      distances: data.distances,
      durations: data.durations,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Rute Optimasi Berantai berbasis jarak jalan raya OSRM (/table/v1/driving)
 * dengan cache 15 menit dan fallback otomatis ke Haversine saat offline/timeout/>60 titik.
 */
export async function buildRoutedOrdersAsync(origin, orders, { fetchImpl = fetch, routeMatrixFn } = {}) {
  const { withCoords, withoutCoords, completed } = partitionOrders(orders);

  if (withCoords.length === 0 || withCoords.length > MAX_OSRM_STOPS) {
    return buildRoutedOrders(origin, orders);
  }

  // Urutkan berdasarkan id agar key cache & indeks matriks selalu stabil
  const sortedStops = [...withCoords].sort((a, b) => a.id - b.id);
  const points = [
    { lat: origin.lat, lng: origin.lng },
    ...sortedStops.map((o) => ({ lat: o.lat, lng: o.lng })),
  ];
  const cacheKey = buildMatrixCacheKey(origin, sortedStops);

  let matrix = getFreshCache(routeMatrixCache, cacheKey, ROUTE_CACHE_TTL_MS);
  if (!matrix) {
    try {
      const candidateMatrix = routeMatrixFn
        ? await routeMatrixFn(points)
        : await fetchOsrmTableMatrix(points, { fetchImpl });

      if (!validateMatrix(candidateMatrix, points.length)) {
        throw new Error('Matriks jarak jalan tidak valid.');
      }
      matrix = candidateMatrix;
      setBoundedCache(routeMatrixCache, cacheKey, matrix);
    } catch {
      return buildRoutedOrders(origin, orders);
    }
  }

  const routedActive = [];
  const remainingIndices = sortedStops.map((_, idx) => idx + 1); // 1..N (0 adalah Toko)
  let currentNode = 0;
  let currentLabel = 'Toko';
  let cumulativeMeters = 0;
  let cumulativeSeconds = 0;

  while (remainingIndices.length > 0) {
    let bestPos = 0;
    let bestMeters = Infinity;

    for (let i = 0; i < remainingIndices.length; i++) {
      const nodeIdx = remainingIndices[i];
      const meters = matrix.distances[currentNode][nodeIdx];
      const candidateOrder = sortedStops[nodeIdx - 1];
      const bestOrder = sortedStops[remainingIndices[bestPos] - 1];

      if (meters < bestMeters || (meters === bestMeters && candidateOrder.id < bestOrder.id)) {
        bestMeters = meters;
        bestPos = i;
      }
    }

    const nextNode = remainingIndices.splice(bestPos, 1)[0];
    const nextOrder = sortedStops[nextNode - 1];
    const legSeconds = matrix.durations[currentNode][nextNode];
    const fromStoreMeters = matrix.distances[0][nextNode];

    cumulativeMeters += bestMeters;
    cumulativeSeconds += legSeconds;

    const stepNum = routedActive.length + 1;
    // Durasi jalan OSRM (detik -> menit) + 2 menit serah terima per stop
    const etaMin = Math.max(2, Math.round(cumulativeSeconds / 60 + stepNum * 2));

    routedActive.push({
      ...nextOrder,
      route_order: stepNum,
      leg_km: Number((bestMeters / 1000).toFixed(2)),
      cumulative_km: Number((cumulativeMeters / 1000).toFixed(2)),
      distance_from_store_km: Number((fromStoreMeters / 1000).toFixed(2)),
      eta_min: etaMin,
      from_label: currentLabel,
      distance_source: 'road',
    });

    currentNode = nextNode;
    currentLabel = `#${stepNum}`;
  }

  const totalRouteKm = Number((cumulativeMeters / 1000).toFixed(2));
  const totalRouteMin = routedActive.length > 0 ? routedActive[routedActive.length - 1].eta_min : 0;

  return {
    active: [...routedActive, ...withoutCoords],
    completed: decorateCompletedOrders(origin, completed),
    total_route_km: totalRouteKm,
    total_route_min: totalRouteMin,
    distance_source: 'road',
  };
}

/**
 * Mengambil geometri GeoJSON LineString mengikuti jalan raya asli dari OSRM /route/v1/driving.
 * Mengembalikan null saat offline, error, atau kurang dari 1 stop berkoordinat.
 */
export async function fetchRouteGeometry(origin, orderedStops, { fetchImpl = fetch } = {}) {
  if (!isValidCoord(origin?.lat, origin?.lng)) return null;
  const validStops = (Array.isArray(orderedStops) ? orderedStops : []).filter((s) =>
    isValidCoord(s?.lat, s?.lng)
  );
  if (validStops.length === 0 || validStops.length > MAX_OSRM_STOPS) {
    return null;
  }

  const points = [origin, ...validStops];
  const cacheKey = points.map((p) => `${roundCoord(p.lat)},${roundCoord(p.lng)}`).join(';');
  const cached = getFreshCache(routeGeometryCache, cacheKey, ROUTE_CACHE_TTL_MS);
  if (cached) return cached;

  const coordsParam = points.map((p) => `${roundCoord(p.lng)},${roundCoord(p.lat)}`).join(';');
  const url = `${OSRM_BASE_URL}/route/v1/driving/${coordsParam}?overview=full&geometries=geojson`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);

  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'KurirKASFood/1.2 (+https://github.com)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;

    const data = await res.json();
    const geometry = data?.routes?.[0]?.geometry;
    if (
      data?.code !== 'Ok' ||
      geometry?.type !== 'LineString' ||
      !Array.isArray(geometry.coordinates) ||
      geometry.coordinates.length < 2
    ) {
      return null;
    }

    const cleanGeometry = {
      type: 'LineString',
      coordinates: geometry.coordinates,
    };
    setBoundedCache(routeGeometryCache, cacheKey, cleanGeometry);
    return cleanGeometry;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export async function geocodeAddress(query, { fetchImpl = fetch } = {}) {
  const normalized = query.trim().toLowerCase();
  if (!normalized || normalized.length < 3) {
    return [];
  }

  const cached = getFreshCache(geocodeCache, normalized, 30 * 60 * 1000);
  if (cached) return cached;

  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', query.trim());
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '5');
  url.searchParams.set('countrycodes', 'id');
  url.searchParams.set('accept-language', 'id');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'KurirKASFood/1.2 (+https://github.com)',
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(`Nominatim HTTP ${res.status}`);
    }

    const raw = await res.json();
    const results = (Array.isArray(raw) ? raw : [])
      .map((item) => ({
        display_name: String(item.display_name || ''),
        lat: Number(item.lat),
        lng: Number(item.lon),
      }))
      .filter((item) => item.display_name && isValidCoord(item.lat, item.lng));

    setBoundedCache(geocodeCache, normalized, results);
    return results;
  } finally {
    clearTimeout(timeout);
  }
}
