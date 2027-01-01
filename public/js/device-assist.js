/**
 * Asistensi perangkat untuk pemakaian Kurir di jalan:
 * - Wake Lock layar (opsional, bisa dimatikan Kurir) saat antrean aktif terlihat.
 * - Getar ringan saat pesanan baru masuk.
 *
 * Tidak mengakses lokasi/GPS, tidak menyimpan data pelanggan.
 */

const WAKE_LOCK_PREF_KEY = 'kas_food_wake_lock_enabled';

function readPreference(storage) {
  if (!storage) return true;
  try {
    const raw = storage.getItem(WAKE_LOCK_PREF_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function savePreference(storage, enabled) {
  if (!storage) return;
  try {
    storage.setItem(WAKE_LOCK_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // abaikan
  }
}

export function createDeviceAssist({
  storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null,
  wakeLockApi = typeof navigator !== 'undefined' ? navigator.wakeLock : null,
  vibrateFn = typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
    ? (pattern) => navigator.vibrate(pattern)
    : null,
} = {}) {
  let enabled = readPreference(storage);
  let activeSentinel = null;
  let desired = false;

  function isSupported() {
    return Boolean(wakeLockApi && typeof wakeLockApi.request === 'function');
  }

  function release() {
    const sentinel = activeSentinel;
    activeSentinel = null;
    if (sentinel) {
      try {
        const released = sentinel.release?.();
        if (released && typeof released.catch === 'function') released.catch(() => {});
      } catch {
        // abaikan
      }
    }
  }

  async function syncWakeLock(shouldHold) {
    desired = Boolean(shouldHold);
    if (!isSupported() || !enabled || !desired) {
      release();
      return false;
    }
    if (activeSentinel || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
      return Boolean(activeSentinel);
    }
    try {
      const sentinel = await wakeLockApi.request('screen');
      if (!enabled || !desired) {
        try {
          sentinel.release?.();
        } catch {
          // abaikan
        }
        return false;
      }
      activeSentinel = sentinel;
      // Browser melepas Wake Lock otomatis saat tab disembunyikan; bersihkan referensinya.
      if (typeof sentinel.addEventListener === 'function') {
        sentinel.addEventListener('release', () => {
          if (activeSentinel === sentinel) activeSentinel = null;
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  function setWakeLockEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    savePreference(storage, enabled);
    if (!enabled) release();
    return enabled;
  }

  function vibrate(pattern) {
    if (!vibrateFn) return false;
    try {
      return Boolean(vibrateFn(pattern));
    } catch {
      return false;
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncWakeLock(desired);
      } else {
        release();
      }
    });
  }

  return {
    isSupported,
    isEnabled: () => enabled,
    setWakeLockEnabled,
    syncWakeLock,
    release,
    vibrate,
  };
}

export const deviceAssist = createDeviceAssist();
