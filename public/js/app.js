import { createAdminView } from './admin.js';
import { api, tokenStore } from './api.js';
import { createCourierView } from './courier.js';
import { deviceAssist } from './device-assist.js';
import { createNotifier } from './sound.js';

const viewKurirEl = document.querySelector('#view-kurir');
const viewAdminEl = document.querySelector('#view-admin');
const headerStoreNameEl = document.querySelector('#header-store-name');
const syncIndicatorEl = document.querySelector('#sync-indicator');
const syncLabelEl = document.querySelector('#sync-label');
const toastContainerEl = document.querySelector('#toast-container');
const connectionCheckBtnEl = document.querySelector('#connection-check-btn');
const soundToggleBtnEl = document.querySelector('#sound-toggle-btn');
const soundToggleLabelEl = document.querySelector('#sound-toggle-label');
const soundUnlockBannerEl = document.querySelector('#sound-unlock-banner');
const soundUnlockBtnEl = document.querySelector('#sound-unlock-btn');

const POLL_INTERVAL_MS = 4000;

function createEmptyState() {
  return {
    store: {
      store_name: 'KAS Food',
      store_address: '',
      lat: -6.2615,
      lng: 106.8142,
    },
    active: [],
    completed: [],
    total_route_km: 0,
    total_route_min: 0,
    distance_source: 'straight',
    summary: {
      total_count: 0,
      active_count: 0,
      completed_count: 0,
      paid_count: 0,
      unpaid_count: 0,
      unpaid_total_amount: 0,
      active_cod_amount: 0,
    },
  };
}

let activeTab = resolveInitialTab();
let state = createEmptyState();
let syncVersion = -1;
let lastEventId = null; // null = belum pernah sinkron penuh sejak login (tidak memutar ulang event lama)
let syncInFlight = false;
let syncQueued = false;
let lastErrorToastAt = 0;
let lastAuthToastAt = 0;

function resolveInitialTab() {
  const hash = window.location.hash.replace('#', '').toLowerCase();
  return hash === 'admin' ? 'admin' : 'kurir';
}

function showToast(message, variant = '') {
  if (!message || !toastContainerEl) return;
  const toast = document.createElement('div');
  toast.className = `toast ${variant}`.trim();
  toast.textContent = message;
  toastContainerEl.appendChild(toast);

  while (toastContainerEl.children.length > 4) {
    toastContainerEl.firstElementChild?.remove();
  }

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.25s ease';
    setTimeout(() => toast.remove(), 260);
  }, 4200);
}

function setSyncStatus(mode) {
  syncIndicatorEl?.classList.remove('connected', 'offline');
  if (mode === 'connected') {
    syncIndicatorEl?.classList.add('connected');
    if (syncLabelEl) syncLabelEl.textContent = 'Terhubung';
  } else if (mode === 'offline') {
    syncIndicatorEl?.classList.add('offline');
    if (syncLabelEl) syncLabelEl.textContent = 'Terputus';
  } else if (mode === 'locked') {
    if (syncLabelEl) syncLabelEl.textContent = 'Terkunci';
  } else {
    if (syncLabelEl) syncLabelEl.textContent = 'Menyambungkan...';
  }
}

function updateSoundUi({ enabled, unlocked }) {
  if (soundToggleBtnEl) {
    soundToggleBtnEl.classList.toggle('active', enabled);
    soundToggleBtnEl.classList.toggle('muted', !enabled);
    soundToggleBtnEl.setAttribute('aria-pressed', String(enabled));
    soundToggleBtnEl.title = enabled
      ? 'Suara notifikasi aktif (klik untuk matikan)'
      : 'Suara notifikasi mati (klik untuk aktifkan)';
    soundToggleBtnEl.querySelector('.icon-sound-on')?.classList.toggle('hidden', !enabled);
    soundToggleBtnEl.querySelector('.icon-sound-off')?.classList.toggle('hidden', enabled);
  }
  if (soundToggleLabelEl) {
    soundToggleLabelEl.textContent = enabled ? 'Suara' : 'Bisu';
  }
  if (soundUnlockBannerEl) {
    soundUnlockBannerEl.classList.toggle('hidden', !enabled || unlocked);
  }
}

const notifier = createNotifier({
  onStateChange: updateSoundUi,
});

function handleFirstGesture() {
  if (notifier.isEnabled() && !notifier.isUnlocked()) {
    notifier.unlock();
  }
  if (notifier.isUnlocked()) {
    document.removeEventListener('pointerdown', handleFirstGesture);
    document.removeEventListener('keydown', handleFirstGesture);
  }
}
document.addEventListener('pointerdown', handleFirstGesture, { passive: true });
document.addEventListener('keydown', handleFirstGesture, { passive: true });

soundToggleBtnEl?.addEventListener('click', async () => {
  const isOn = await notifier.toggle();
  if (isOn) {
    showToast('Suara notifikasi diaktifkan.', 'paid');
  } else {
    showToast('Suara notifikasi dimatikan.');
  }
});

soundUnlockBtnEl?.addEventListener('click', async () => {
  await notifier.testSound();
  showToast('Suara notifikasi aktif & diuji.', 'paid');
});

function renderActiveView({ flashId = null } = {}) {
  if (activeTab === 'kurir') {
    courierView.render({ flashId });
  } else {
    adminView.render({ flashId });
  }
}

function clearSensitiveData() {
  state = createEmptyState();
  syncVersion = -1;
  lastEventId = null;
  adminView?.setCourierLive?.(null);
  if (headerStoreNameEl) headerStoreNameEl.textContent = 'KAS Food';
}

function findOrderIdByCode(code) {
  if (!code) return null;
  const found =
    state.active.find((o) => o.order_code === code) ||
    state.completed.find((o) => o.order_code === code);
  return found?.id || null;
}

function processSyncEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const selfClientId = api.getClientId();
  let firstAffectedOrderId = null;

  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue;
    // Aksi yang berasal dari tab/perangkat ini sudah ditampilkan toast & suaranya secara lokal.
    if (ev.origin_client_id && ev.origin_client_id === selfClientId) continue;

    if (ev.type === 'order:created') {
      const order = ev.order;
      if (!order) continue;
      if (!firstAffectedOrderId) {
        firstAffectedOrderId = findOrderIdByCode(order.order_code);
      }
      notifier.notifyOrderCreated(order, { role: activeTab });
      if (activeTab === 'kurir') {
        deviceAssist.vibrate([150, 80, 150]);
        showToast(`Pesanan baru masuk: ${order.order_code} (${order.customer_name})`);
      }
    } else if (ev.type === 'order:updated') {
      const order = ev.order;
      if (!order) continue;
      if (!firstAffectedOrderId) {
        firstAffectedOrderId = order.id || findOrderIdByCode(order.order_code);
      }
      const changed = ev.changed_fields || [];
      const paymentChanged =
        changed.includes('payment_status') ||
        (ev.previous_payment_status && order.payment_status !== ev.previous_payment_status);
      if (paymentChanged) {
        const isPaid = order.payment_status === 'LUNAS';
        showToast(
          `${order.order_code} (${order.customer_name}) diubah menjadi ${isPaid ? 'LUNAS' : 'BELUM LUNAS'}.`,
          isPaid ? 'paid' : 'unpaid'
        );
      } else if (changed.includes('delivery_status') && activeTab === 'kurir') {
        showToast(`Status pengantaran ${order.order_code} diperbarui Admin.`);
      }
    } else if (ev.type === 'order:completed') {
      const order = ev.order;
      if (!order) continue;
      if (!firstAffectedOrderId) {
        firstAffectedOrderId = order.id || findOrderIdByCode(order.order_code);
      }
      notifier.notifyOrderCompleted(order, { role: activeTab });
      if (activeTab === 'admin') {
        showToast(`Kurir menyelesaikan pengantaran ${order.order_code} (${order.customer_name}).`, 'paid');
      }
    } else if (ev.type === 'order:deleted') {
      if (activeTab === 'kurir' && ev.order_code) {
        showToast(`Pesanan ${ev.order_code} dihapus oleh Admin.`);
      }
    } else if (ev.type === 'store:updated') {
      if (activeTab === 'kurir') {
        showToast('Titik toko diperbarui. Urutan rute telah dihitung ulang.');
      }
    }
  }

  return firstAffectedOrderId;
}

async function syncNow({ forceFull = false, flashId = null } = {}) {
  const canSync =
    (courierView.isAuthenticated() || adminView.isAuthenticated()) &&
    tokenStore.hasAnyValidToken();

  if (!canSync) {
    const hadData = state.active.length > 0 || state.completed.length > 0 || lastEventId !== null;
    clearSensitiveData();
    setSyncStatus('locked');
    if (hadData) renderActiveView();
    return;
  }

  if (syncInFlight) {
    syncQueued = true;
    return;
  }

  syncInFlight = true;
  try {
    const isInitialSync = lastEventId === null || syncVersion < 0;
    if (isInitialSync && syncLabelEl?.textContent !== 'Terhubung') {
      setSyncStatus('connecting');
    }
    const params = {
      forceRefresh: Boolean(forceFull || isInitialSync),
    };
    // Hanya kirim cursor event setelah sinkron penuh pertama selesai (mencegah suara untuk pesanan lama).
    if (lastEventId !== null) {
      params.lastEventId = lastEventId;
      params.version = syncVersion;
    }

    // Tab Admin wajib memakai token Admin agar server menyertakan data posisi live Kurir.
    const syncRole = activeTab === 'admin' && adminView.isAuthenticated() ? 'admin' : 'courier';
    const data = await api.sync({ ...params, role: syncRole });
    setSyncStatus('connected');
    void courierView.flushPending();
    if (data.courier_live !== undefined) {
      adminView.setCourierLive(data.courier_live);
    }

    if (data.unchanged) {
      return;
    }

    state = {
      ...createEmptyState(),
      ...data,
      store: data.store || state.store,
      active: Array.isArray(data.active) ? data.active : [],
      completed: Array.isArray(data.completed) ? data.completed : [],
      summary: data.summary || state.summary,
    };
    if (headerStoreNameEl && state.store?.store_name) {
      headerStoreNameEl.textContent = state.store.store_name;
    }

    lastEventId = Number.isFinite(Number(data.last_event_id)) ? Number(data.last_event_id) : 0;
    syncVersion = data.has_more ? -1 : Number(data.version ?? data.current_version ?? 0);

    const eventFlashId = processSyncEvents(data.events);
    renderActiveView({ flashId: flashId || eventFlashId || null });
  } catch (err) {
    if (err.status === 401) {
      // api.js sudah menghapus token yang ditolak server. Verifikasi ulang kedua peran
      // agar sesi Admin yang masih valid tidak ikut terkunci akibat token Kurir kedaluwarsa.
      lastEventId = null;
      syncVersion = -1;
      await Promise.allSettled([courierView.recheckAuth(), adminView.recheckAuth()]);
      if (!courierView.isAuthenticated() && !adminView.isAuthenticated()) {
        clearSensitiveData();
        setSyncStatus('locked');
        renderActiveView();
      }
      const now = Date.now();
      if (now - lastAuthToastAt > 30_000 && !courierView.isAuthenticated() && !adminView.isAuthenticated()) {
        lastAuthToastAt = now;
        showToast('Sesi berakhir. Silakan masuk kembali dengan PIN.', 'error');
      }
    } else {
      setSyncStatus('offline');
      const now = Date.now();
      if (now - lastErrorToastAt > 30_000) {
        lastErrorToastAt = now;
        showToast(err.message || 'Koneksi ke server terputus.', 'error');
      }
    }
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      syncQueued = false;
      setTimeout(() => syncNow({ forceFull: true }), 120);
    }
  }
}

async function refreshData({ flashId = null } = {}) {
  await syncNow({ forceFull: true, flashId });
}

async function handleAuthChange({ loggedOut = false } = {}) {
  if (loggedOut) {
    clearSensitiveData();
    renderActiveView();
  }
  await syncNow({ forceFull: true });
}

const courierView = createCourierView({
  container: viewKurirEl,
  getState: () => state,
  refreshData,
  showToast,
  notifier,
  onAuthChange: handleAuthChange,
});

const adminView = createAdminView({
  container: viewAdminEl,
  getState: () => state,
  refreshData,
  showToast,
  notifier,
  onAuthChange: handleAuthChange,
});

function switchTab(nextTab, { updateHash = true } = {}) {
  if (nextTab !== 'admin' && nextTab !== 'kurir') return;
  activeTab = nextTab;

  if (updateHash) {
    const nextHash = `#${nextTab}`;
    if (window.location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
  }

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === nextTab);
  });

  if (nextTab === 'kurir') {
    viewAdminEl.classList.add('hidden');
    viewKurirEl.classList.remove('hidden');
    adminView.onHide();
    courierView.onShow();
  } else {
    viewKurirEl.classList.add('hidden');
    viewAdminEl.classList.remove('hidden');
    courierView.onHide();
    adminView.onShow();
  }
}

document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.dataset.tab);
  });
});

window.addEventListener('hashchange', () => {
  switchTab(resolveInitialTab(), { updateHash: false });
});

// Sinkronisasi ringan berbasis versi saat tab terlihat (hemat kuota D1, tanpa SSE yang tak bisa kirim header).
setInterval(() => {
  if (document.visibilityState === 'visible') {
    syncNow();
  }
}, POLL_INTERVAL_MS);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncNow();
  }
});

connectionCheckBtnEl?.addEventListener('click', async () => {
  if (connectionCheckBtnEl.disabled) return;
  connectionCheckBtnEl.disabled = true;
  const originalLabel = connectionCheckBtnEl.textContent;
  connectionCheckBtnEl.textContent = 'Memeriksa...';
  try {
    await api.health();
    showToast('Server dapat dijangkau. Koneksi internet aktif.', 'paid');
    await syncNow({ forceFull: true });
    if (!courierView.isAuthenticated() && !adminView.isAuthenticated()) {
      showToast('Server aktif, tetapi sesi terkunci. Masukkan PIN untuk menyambungkan data.');
    }
  } catch (err) {
    if (err.status === 0) {
      setSyncStatus('offline');
      showToast('Server tidak dapat dijangkau. Periksa sinyal atau Private DNS lalu coba lagi.', 'error');
    } else {
      showToast(err.message || 'Pemeriksaan koneksi gagal.', 'error');
    }
  } finally {
    connectionCheckBtnEl.disabled = false;
    connectionCheckBtnEl.textContent = originalLabel;
  }
});

window.addEventListener('online', () => {
  syncNow({ forceFull: true });
  void courierView.flushPending();
});

window.addEventListener('offline', () => {
  setSyncStatus('offline');
});

// Sinkron antar tab pada browser yang sama (mis. Admin login di tab lain, token tersimpan di localStorage).
window.addEventListener('storage', (event) => {
  if (
    event.key === 'kas_food_token_admin' ||
    event.key === 'kas_food_token_courier'
  ) {
    clearSensitiveData();
    Promise.allSettled([courierView.recheckAuth(), adminView.recheckAuth()]).then(() => {
      syncNow({ forceFull: true });
    });
  }
});

// Service Worker shell (offline-resilien): hanya cache aset statis, tidak pernah cache API/data pelanggan.
if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(new URL('../sw.js', import.meta.url), {
      scope: new URL('../', import.meta.url).href,
    }).catch(() => {
      // Service Worker opsional; aplikasi tetap berjalan normal bila tidak didukung.
    });
  });
}

// Inisialisasi aplikasi (tanpa suara untuk pesanan lama)
switchTab(activeTab, { updateHash: false });
syncNow();
