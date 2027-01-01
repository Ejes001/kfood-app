/**
 * Pelacakan posisi live Kurir (opt-out, hemat baterai & kuota).
 *
 * PRIVASI:
 * - Hanya mengirim lat/lng/akurasi ke server saat tab Kurir aktif & terautentikasi.
 * - Server menimpa SATU baris (tanpa riwayat) dan hanya Admin yang bisa membacanya.
 * - Tidak mengakses kontak, foto, atau data pelanggan.
 */

export const LIVE_PREF_KEY = 'kas_food_live_share_enabled';
export const LIVE_SEND_INTERVAL_MS = 12_000;
export const LIVE_MIN_MOVE_M = 12;
export const LIVE_FORCE_RESEND_MS = 45_000;

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6_371_000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function shouldSendLiveUpdate({
  now,
  lastSentAt = null,
  lastLat = null,
  lastLng = null,
  lat,
  lng,
  intervalMs = LIVE_SEND_INTERVAL_MS,
  minMoveM = LIVE_MIN_MOVE_M,
  forceResendMs = LIVE_FORCE_RESEND_MS,
}) {
  if (lastSentAt === null) return true;
  if (now - lastSentAt >= forceResendMs) return true;
  if (now - lastSentAt < intervalMs) return false;
  if (lastLat === null || lastLng === null) return true;
  return haversineMeters(lastLat, lastLng, lat, lng) >= minMoveM;
}

function getDefaultStorage() {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function createCourierLiveTracker({
  send,
  clearRemote = async () => {},
  isActive = () => true,
  onStatusChange = () => {},
  storage = getDefaultStorage(),
  geolocationApi = typeof navigator !== 'undefined' ? navigator.geolocation : null,
  nowFn = () => Date.now(),
}) {
  let enabled = (() => {
    if (!storage) return true;
    try {
      return storage.getItem(LIVE_PREF_KEY) !== '0';
    } catch {
      return true;
    }
  })();
  let status = 'idle'; // idle | waiting | active | denied
  let watchId = null;
  let lastSentAt = null;
  let lastLat = null;
  let lastLng = null;
  let inFlight = false;

  function setStatus(next) {
    status = next;
    onStatusChange(status);
  }

  function isSupported() {
    return Boolean(geolocationApi && typeof geolocationApi.watchPosition === 'function');
  }

  function stop() {
    if (watchId !== null && geolocationApi?.clearWatch) {
      try {
        geolocationApi.clearWatch(watchId);
      } catch {
        // abaikan
      }
      watchId = null;
    }
    if (status !== 'denied') setStatus('idle');
  }

  async function handlePosition(position) {
    const coords = position?.coords;
    const lat = Number(coords?.lat);
    const lng = Number(coords?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const now = nowFn();
    if (inFlight || !shouldSendLiveUpdate({ now, lastSentAt, lastLat, lastLng, lat, lng })) return;

    lastSentAt = now;
    inFlight = true;
    const accuracyRaw = Number(coords?.accuracy);
    const payload = {
      lat,
      lng,
      accuracy_m: Number.isFinite(accuracyRaw) && accuracyRaw >= 0 ? Math.round(accuracyRaw) : null,
    };
    try {
      await send(payload);
      lastLat = lat;
      lastLng = lng;
      if (status !== 'denied') setStatus('active');
    } catch {
      lastSentAt = null;
      if (status !== 'denied') setStatus('waiting');
    } finally {
      inFlight = false;
    }
  }

  function handleError(err) {
    if (err?.code === 1) {
      if (watchId !== null && geolocationApi?.clearWatch) {
        try { geolocationApi.clearWatch(watchId); } catch { /* abaikan */ }
        watchId = null;
      }
      setStatus('denied');
      return;
    }
    if (status !== 'denied') setStatus('waiting');
  }

  function start() {
    if (watchId !== null || status === 'denied') return;
    setStatus('waiting');
    try {
      watchId = geolocationApi.watchPosition(handlePosition, handleError, {
        enableHighAccuracy: false, // hemat baterai; akurasi jalan sudah cukup untuk peta Admin
        maximumAge: 10_000,
        timeout: 10_000,
      });
    } catch {
      stop();
    }
  }

  function sync() {
    const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
    if (isSupported() && enabled && isActive() && visible) {
      start();
    } else {
      stop();
    }
  }

  function setEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    try {
      storage?.setItem(LIVE_PREF_KEY, enabled ? '1' : '0');
    } catch {
      // abaikan
    }
    if (!enabled) {
      stop();
      void clearRemote();
    } else {
      sync();
    }
    return enabled;
  }

  function resetSentState() {
    lastSentAt = null;
    lastLat = null;
    lastLng = null;
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') sync();
      else stop();
    });
  }

  return {
    isSupported,
    isEnabled: () => enabled,
    getStatus: () => status,
    setEnabled,
    sync,
    stop,
    resetSentState,
  };
}
