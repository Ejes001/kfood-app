import { api } from './api.js';
import { loadLeaflet } from './map-loader.js';
import {
  escapeHtml,
  formatLiveAge,
  formatItemsSummary,
  formatKm,
  formatRupiah,
  formatTimeLocal,
  hasCoords,
  parseItemsJson,
} from './utils.js';

export function createAdminView({ container, getState, refreshData, showToast, notifier, onAuthChange }) {
  let auth = { loaded: false, pin_configured: true, authenticated: false };
  let lastAuthCheck = 0;
  let networkInfo = null;
  let filter = 'all'; // 'all' | 'active' | 'completed' | 'unpaid' | 'paid'
  let searchQuery = '';
  let orderModalOpen = false;
  let editingId = null;
  let confirmingDeleteId = null;
  let openPanel = null; // null | 'lan' | 'store' | 'pin'
  let geocodeResults = [];
  let storeGeocodeResults = [];
  let orderPickerOpen = false;
  let storePickerOpen = false;
  let coordAccordionOpen = false;
  let authError = '';
  let authBusy = false;
  let formDraft = createEmptyDraft();
  let formBusy = false;
  let parseMapsBusy = false;
  let parseStoreMapsBusy = false;
  let parseOrderSeq = 0;
  let parseStoreSeq = 0;
  let orderMapsFeedback = null;
  let storeMapsFeedback = null;
  let storeMapsInputValue = '';
  let lastAutoParsedOrderMaps = '';
  let lastAutoParsedStoreMaps = '';
  let activeOrderParseRaw = '';
  let activeStoreParseRaw = '';
  let storeBusy = false;
  let pinBusy = false;
  let courierPinBusy = false;
  let orderMap = null;
  let orderMarker = null;
  let storeMap = null;
  let storeMarker = null;
  let courierMapOpen = false;
  let courierLiveMap = null;
  let courierLiveLayerGroup = null;
  let courierLiveMarker = null;
  let lastCourierLive = null;
  let lastFlashId = null;

  function createEmptyItem() {
    return { name: '', qty: '1', unit_price: '' };
  }

  function createEmptyDraft() {
    return {
      customer_name: '',
      customer_phone: '',
      items: [createEmptyItem()],
      manual_total_mode: false,
      manual_total: '',
      address: '',
      maps_input: '',
      lat: '',
      lng: '',
      payment_status: 'BELUM_LUNAS',
      notes: '',
    };
  }

  function hasDraftCoords() {
    const latStr = String(formDraft.lat ?? '').trim();
    const lngStr = String(formDraft.lng ?? '').trim();
    if (!latStr || !lngStr) return false;
    const lat = Number(latStr);
    const lng = Number(lngStr);
    return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  }

  function computeItemsTotals(items) {
    let validCount = 0;
    let sum = 0;
    let hasMissingPrice = false;
    for (const item of items) {
      const name = String(item.name || '').trim();
      const qty = Math.max(1, Number.parseInt(item.qty, 10) || 1);
      const priceStr = String(item.unit_price ?? '').trim();
      if (!name && !priceStr) continue;
      if (name) validCount += 1;
      if (priceStr !== '' && Number.isFinite(Number(priceStr)) && Number(priceStr) >= 0) {
        sum += qty * Math.round(Number(priceStr));
      } else if (name) {
        hasMissingPrice = true;
      }
    }
    return { validCount, sum, hasMissingPrice };
  }

  function getEffectiveTotalAmount() {
    if (formDraft.manual_total_mode) {
      const num = Number(formDraft.manual_total);
      return Number.isFinite(num) && num >= 0 ? Math.round(num) : 0;
    }
    return computeItemsTotals(formDraft.items).sum;
  }

  function buildFormSummaryText() {
    const { validCount } = computeItemsTotals(formDraft.items);
    const total = getEffectiveTotalAmount();
    const payLabel = formDraft.payment_status === 'LUNAS' ? 'Lunas' : 'Belum Lunas';
    const coordLabel = hasDraftCoords() ? 'Titik siap' : 'Tanpa titik peta';
    return `${validCount} item · Total ${formatRupiah(total)} · ${payLabel} · ${coordLabel}`;
  }

  function updateBodyScrollLock() {
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('modal-open', orderModalOpen);
    }
  }

  function destroyOrderMap() {
    if (orderMap) {
      try { orderMap.remove(); } catch { /* abaikan */ }
      orderMap = null;
      orderMarker = null;
    }
  }

  function destroyStoreMap() {
    if (storeMap) {
      try { storeMap.remove(); } catch { /* abaikan */ }
      storeMap = null;
      storeMarker = null;
    }
  }

  function destroyCourierLiveMap() {
    if (courierLiveMap) {
      try { courierLiveMap.remove(); } catch { /* abaikan */ }
      courierLiveMap = null;
      courierLiveLayerGroup = null;
      courierLiveMarker = null;
    }
  }

  function destroyMaps() {
    destroyOrderMap();
    destroyStoreMap();
    destroyCourierLiveMap();
  }

  function isContainerVisible() {
    return !container.classList.contains('hidden');
  }

  function lockSession(message) {
    auth.loaded = true;
    auth.authenticated = false;
    authError = message || '';
    orderModalOpen = false;
    editingId = null;
    networkInfo = null;
    courierMapOpen = false;
    lastCourierLive = null;
    updateBodyScrollLock();
    destroyMaps();
    if (isContainerVisible()) render({ forceFull: true });
  }

  function getSiteBaseUrl() {
    if (networkInfo?.public_url) {
      return String(networkInfo.public_url).replace(/\/+$/, '');
    }
    const cleanPath = window.location.pathname
      .replace(/\/index\.html$/i, '')
      .replace(/\/+$/, '');
    return `${window.location.origin}${cleanPath}`;
  }

  async function syncAuthStatus() {
    lastAuthCheck = Date.now();
    try {
      const res = await api.getAuthStatus('admin');
      auth = {
        loaded: true,
        pin_configured: res.pin_configured !== false,
        authenticated: Boolean(res.authenticated && res.role === 'admin'),
      };
      if (auth.authenticated) {
        loadNetworkInfo();
      } else {
        networkInfo = null;
      }
    } catch (err) {
      auth = { loaded: true, pin_configured: true, authenticated: false };
      if (err.status !== 0) authError = err.message;
    }
  }

  async function loadNetworkInfo() {
    try {
      networkInfo = await api.getNetworkInfo();
      if (openPanel === 'lan' && !orderModalOpen) render();
    } catch {
      networkInfo = null;
    }
  }

  function getFilteredOrders() {
    const state = getState();
    const combined = [...state.active, ...state.completed];
    const q = searchQuery.trim().toLowerCase();

    return combined.filter((order) => {
      if (filter === 'active' && order.delivery_status !== 'BELUM_DIANTAR') return false;
      if (filter === 'completed' && order.delivery_status !== 'SELESAI') return false;
      if (filter === 'unpaid' && order.payment_status !== 'BELUM_LUNAS') return false;
      if (filter === 'paid' && order.payment_status !== 'LUNAS') return false;
      if (!q) return true;
      return (
        order.customer_name.toLowerCase().includes(q) ||
        order.address.toLowerCase().includes(q) ||
        order.order_code.toLowerCase().includes(q) ||
        order.items_summary.toLowerCase().includes(q)
      );
    });
  }

  function syncLiveOrderFormMetrics() {
    const items = formDraft.items;
    items.forEach((item, idx) => {
      const subEl = container.querySelector(`[data-item-subtotal="${idx}"]`);
      if (!subEl) return;
      const qty = Math.max(1, Number.parseInt(item.qty, 10) || 1);
      const priceStr = String(item.unit_price ?? '').trim();
      if (priceStr !== '' && Number.isFinite(Number(priceStr)) && Number(priceStr) >= 0) {
        subEl.textContent = formatRupiah(qty * Math.round(Number(priceStr)));
      } else {
        subEl.textContent = 'Rp 0';
      }
    });

    const autoTotalEl = container.querySelector('#order-auto-total-value');
    if (autoTotalEl) {
      autoTotalEl.textContent = formatRupiah(computeItemsTotals(items).sum);
    }

    const summaryEl = container.querySelector('#order-form-summary');
    if (summaryEl) {
      summaryEl.textContent = buildFormSummaryText();
    }

    const coordStatusEl = container.querySelector('#order-coord-status');
    if (coordStatusEl) {
      if (hasDraftCoords()) {
        coordStatusEl.className = 'coord-status ready';
        coordStatusEl.textContent = `✓ Titik siap (${Number(formDraft.lat).toFixed(4)}, ${Number(formDraft.lng).toFixed(4)})`;
      } else {
        coordStatusEl.className = 'coord-status empty';
        coordStatusEl.textContent = 'Belum ada titik peta';
      }
    }
  }

  async function mountOrderPicker() {
    if (!orderPickerOpen || !orderModalOpen) return;
    const el = container.querySelector('#admin-order-map');
    if (!el) return;

    const store = getState().store;
    const initialLat = hasDraftCoords() ? Number(formDraft.lat) : store.lat;
    const initialLng = hasDraftCoords() ? Number(formDraft.lng) : store.lng;

    try {
      const L = await loadLeaflet();
      if (!orderPickerOpen || !orderModalOpen || !container.querySelector('#admin-order-map')) return;
      destroyOrderMap();

      orderMap = L.map(el).setView([initialLat, initialLng], 15);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap',
        maxZoom: 19,
      }).addTo(orderMap);

      orderMarker = L.marker([initialLat, initialLng], { draggable: true }).addTo(orderMap);

      const updateDraftCoords = (lat, lng) => {
        formDraft.lat = lat.toFixed(6);
        formDraft.lng = lng.toFixed(6);
        const latInput = container.querySelector('#order-lat');
        const lngInput = container.querySelector('#order-lng');
        if (latInput) latInput.value = formDraft.lat;
        if (lngInput) lngInput.value = formDraft.lng;
        syncLiveOrderFormMetrics();
      };

      orderMarker.on('dragend', () => {
        const pos = orderMarker.getLatLng();
        updateDraftCoords(pos.lat, pos.lng);
      });

      orderMap.on('click', (e) => {
        orderMarker.setLatLng(e.latlng);
        updateDraftCoords(e.latlng.lat, e.latlng.lng);
      });

      setTimeout(() => orderMap?.invalidateSize(), 80);
    } catch (err) {
      el.outerHTML = `<div class="map-fallback">${escapeHtml(err.message)} Isi koordinat manual jika diperlukan.</div>`;
    }
  }

  async function mountStorePicker() {
    if (!storePickerOpen || openPanel !== 'store') return;
    const el = container.querySelector('#admin-store-map');
    if (!el) return;

    const store = getState().store;
    const latInput = container.querySelector('#store-lat');
    const lngInput = container.querySelector('#store-lng');
    const lat = Number(latInput?.value) || store.lat;
    const lng = Number(lngInput?.value) || store.lng;

    try {
      const L = await loadLeaflet();
      if (!storePickerOpen || !container.querySelector('#admin-store-map')) return;
      destroyStoreMap();

      storeMap = L.map(el).setView([lat, lng], 15);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap',
        maxZoom: 19,
      }).addTo(storeMap);

      storeMarker = L.marker([lat, lng], { draggable: true }).addTo(storeMap);
      const apply = (newLat, newLng) => {
        const li = container.querySelector('#store-lat');
        const lgi = container.querySelector('#store-lng');
        if (li) li.value = newLat.toFixed(6);
        if (lgi) lgi.value = newLng.toFixed(6);
      };

      storeMarker.on('dragend', () => {
        const p = storeMarker.getLatLng();
        apply(p.lat, p.lng);
      });
      storeMap.on('click', (e) => {
        storeMarker.setLatLng(e.latlng);
        apply(e.latlng.lat, e.latlng.lng);
      });

      setTimeout(() => storeMap?.invalidateSize(), 80);
    } catch (err) {
      el.outerHTML = `<div class="map-fallback">${escapeHtml(err.message)}</div>`;
    }
  }

  function liveStatusInfo(live = lastCourierLive) {
    if (!live || !Number.isFinite(Number(live.lat)) || !Number.isFinite(Number(live.lng))) {
      return { label: 'Kurir belum berbagi posisi', tone: 'off', hasPoint: false };
    }
    const ageMs = live.age_ms !== undefined
      ? Number(live.age_ms)
      : Math.max(0, Date.now() - Date.parse(live.updated_at || ''));
    if (live.stale || ageMs > 90_000) {
      return { label: `Terakhir terlihat ${formatLiveAge(ageMs)}`, tone: 'stale', hasPoint: true };
    }
    return { label: `Live · ${formatLiveAge(ageMs)}`, tone: 'live', hasPoint: true };
  }

  function renderCourierLiveChipHtml(live = lastCourierLive) {
    const info = liveStatusInfo(live);
    return `<span class="courier-live-chip ${info.tone}" id="courier-live-chip" role="status">
      <span class="courier-live-dot" aria-hidden="true"></span>
      ${escapeHtml(info.label)}
    </span>`;
  }

  function renderCourierLivePanelHtml(live = lastCourierLive) {
    const info = liveStatusInfo(live);
    return `
      <div class="courier-live-panel" id="courier-live-panel">
        <div class="courier-live-panel-head">
          <div class="courier-live-panel-title">
            <strong>Posisi Kurir Live</strong>
            ${renderCourierLiveChipHtml(live)}
          </div>
          <div class="courier-live-panel-actions">
            ${info.hasPoint
              ? `<button type="button" class="btn btn-sm btn-outline" data-action="focus-courier">Fokus ke Kurir</button>`
              : ''}
            <button type="button" class="btn btn-sm ${courierMapOpen ? 'btn-primary' : 'btn-outline'}"
              data-action="toggle-courier-map" aria-expanded="${courierMapOpen}">
              ${courierMapOpen ? 'Tutup Peta Kurir' : 'Lihat Peta Kurir'}
            </button>
          </div>
        </div>
        ${courierMapOpen
          ? `<div class="map-shell" id="admin-live-map-shell">
              <div id="admin-live-map-canvas" class="map-canvas"></div>
            </div>`
          : ''}
      </div>
    `;
  }

  async function updateCourierLiveMarker(live = lastCourierLive, { fit = false } = {}) {
    if (!courierMapOpen || !courierLiveMap || !courierLiveLayerGroup) return;
    if (courierLiveMarker) {
      courierLiveLayerGroup.removeLayer(courierLiveMarker);
      courierLiveMarker = null;
    }
    const info = liveStatusInfo(live);
    if (!info.hasPoint) return;

    try {
      const L = await loadLeaflet();
      if (!courierLiveMap || !courierLiveLayerGroup) return;
      const lat = Number(live.lat);
      const lng = Number(live.lng);
      const acc = Number.isFinite(Number(live.accuracy_m)) ? Math.round(Number(live.accuracy_m)) : null;
      courierLiveMarker = L.circleMarker([lat, lng], {
        radius: 9,
        color: '#ffffff',
        weight: 3,
        fillColor: info.tone === 'live' ? '#c2410c' : '#71717a',
        fillOpacity: 1,
        className: info.tone === 'live' ? 'courier-live-marker' : '',
      })
        .bindPopup(
          `<strong>Posisi Kurir</strong><br>${escapeHtml(info.label)}` +
          (acc !== null ? `<br>Akurasi ~${acc} m` : '')
        )
        .addTo(courierLiveLayerGroup);
      if (fit) {
        courierLiveMap.setView([lat, lng], Math.max(courierLiveMap.getZoom(), 14));
      }
    } catch {
      // Peta gagal dimuat; status teks tetap tampil.
    }
  }

  async function mountCourierLiveMap() {
    if (!courierMapOpen || !auth.authenticated) return;
    const el = container.querySelector('#admin-live-map-canvas');
    if (!el || courierLiveMap) {
      await updateCourierLiveMarker(lastCourierLive, { fit: false });
      return;
    }
    try {
      const L = await loadLeaflet();
      if (!courierMapOpen || !container.querySelector('#admin-live-map-canvas')) return;
      destroyCourierLiveMap();

      const state = getState();
      const store = state.store;
      const center = Number.isFinite(Number(lastCourierLive?.lat)) && Number.isFinite(Number(lastCourierLive?.lng))
        ? [Number(lastCourierLive.lat), Number(lastCourierLive.lng)]
        : [store.lat, store.lng];
      courierLiveMap = L.map(el).setView(center, 14);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap',
        maxZoom: 19,
      }).addTo(courierLiveMap);
      courierLiveLayerGroup = L.layerGroup().addTo(courierLiveMap);

      const storeIcon = L.divIcon({
        className: '',
        html: `<div class="leaflet-store-pin">${escapeHtml(store.store_name || 'Toko')}</div>`,
        iconSize: [null, null],
        iconAnchor: [32, 14],
      });
      L.marker([store.lat, store.lng], { icon: storeIcon })
        .bindPopup(`<strong>${escapeHtml(store.store_name)}</strong>`)
        .addTo(courierLiveLayerGroup);

      for (const order of (state.active || []).filter((o) => hasCoords(o) && o.route_order !== null)) {
        const icon = L.divIcon({
          className: '',
          html: `<div class="leaflet-stop-pin">${escapeHtml(order.route_order)}</div>`,
          iconSize: [28, 28],
          iconAnchor: [14, 14],
        });
        L.marker([order.lat, order.lng], { icon })
          .bindPopup(`<strong>#${escapeHtml(order.route_order)} ${escapeHtml(order.customer_name)}</strong>`)
          .addTo(courierLiveLayerGroup);
      }

      await updateCourierLiveMarker(lastCourierLive, { fit: false });
      setTimeout(() => courierLiveMap?.invalidateSize(), 60);
    } catch (err) {
      const shell = container.querySelector('#admin-live-map-shell');
      if (shell) {
        shell.innerHTML = `<div class="map-fallback">${escapeHtml(err.message || 'Peta tidak dapat dimuat.')}</div>`;
      }
    }
  }

  function setCourierLive(live) {
    lastCourierLive = live || null;
    const chipEl = container.querySelector('#courier-live-chip');
    if (chipEl) {
      const info = liveStatusInfo();
      chipEl.className = `courier-live-chip ${info.tone}`;
      chipEl.innerHTML = `<span class="courier-live-dot" aria-hidden="true"></span>${escapeHtml(info.label)}`;
    }
    void updateCourierLiveMarker();
  }

  function renderAuthGate() {
    const pinMissing = auth.loaded && !auth.pin_configured;
    const existingPin = container.querySelector('#auth-pin')?.value || '';
    const hadFocus = document.activeElement?.id === 'auth-pin';
    container.innerHTML = `
      <div class="auth-wrapper">
        <div class="card auth-card">
          <div class="auth-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
            </svg>
          </div>
          <h2>Masuk Admin Toko</h2>
          <p>Masukkan PIN Admin untuk menginput pesanan, mengatur status pembayaran, dan melihat data pelanggan.</p>

          ${pinMissing
            ? `<div class="alert-box alert-error" style="margin-bottom:14px;">PIN Admin server belum dikonfigurasi. Pemilik toko harus mengatur secret <code>ADMIN_PIN</code> di Cloudflare Workers.</div>`
            : ''}
          ${authError ? `<div class="alert-box alert-error" style="margin-bottom: 14px;">${escapeHtml(authError)}</div>` : ''}

          <form id="admin-login-form" class="form-stack" autocomplete="off">
            <div class="field">
              <label for="auth-pin">PIN Admin (6–8 digit angka)</label>
              <input id="auth-pin" class="input pin-input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required placeholder="••••••" autocomplete="current-password">
            </div>
            <button type="submit" class="btn btn-primary btn-block" ${authBusy ? 'disabled' : ''}>
              ${authBusy ? 'Memproses...' : 'Masuk ke Admin'}
            </button>
          </form>
        </div>
      </div>
    `;
    const pinInput = container.querySelector('#auth-pin');
    if (pinInput && existingPin) pinInput.value = existingPin;
    if (pinInput && hadFocus) pinInput.focus({ preventScroll: true });
  }

  function renderStatsHtml(summary) {
    return `
      <div class="stat-tile">
        <div class="stat-label">Total Pesanan</div>
        <div class="stat-value">${escapeHtml(summary.total_count)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Belum Diantar</div>
        <div class="stat-value accent-brand">${escapeHtml(summary.active_count)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Selesai Diantar</div>
        <div class="stat-value accent-paid">${escapeHtml(summary.completed_count)}</div>
      </div>
      <div class="stat-tile">
        <div class="stat-label">Total Belum Lunas</div>
        <div class="stat-value accent-amber">${escapeHtml(formatRupiah(summary.unpaid_total_amount))}</div>
      </div>
    `;
  }

  function renderOrderRow(order) {
    const isPaid = order.payment_status === 'LUNAS';
    const isDone = order.delivery_status === 'SELESAI';
    const isConfirmDelete = confirmingDeleteId === order.id;
    const flashClass = lastFlashId === order.id ? 'live-flash' : '';
    const doneTime = formatTimeLocal(order.delivered_at);
    const sourceSuffix = order.distance_source === 'road' ? ' · Jalan' : '';

    return `
      <article class="admin-order-card ${flashClass}" data-order-id="${order.id}">
        <div class="admin-order-top">
          <div style="min-width:0;">
            <div class="admin-order-badges" style="margin-bottom: 6px;">
              <span class="order-code">${escapeHtml(order.order_code)}</span>
              ${!isDone && order.route_order !== null
                ? `<span class="badge badge-brand">Rute #${escapeHtml(order.route_order)} · ${escapeHtml(formatKm(order.distance_from_store_km))}${escapeHtml(sourceSuffix)}</span>`
                : !isDone
                  ? `<span class="badge badge-spice">Tanpa titik peta</span>`
                  : ''}
              <span class="badge ${isDone ? 'badge-paid' : 'badge-neutral'}">
                ${isDone ? `Selesai${doneTime ? ` · ${escapeHtml(doneTime)}` : ''}` : 'Belum Diantar'}
              </span>
            </div>
            <h3 class="customer-name">${escapeHtml(order.customer_name)}</h3>
            ${order.customer_phone ? `<div class="field-hint">${escapeHtml(order.customer_phone)}</div>` : ''}
          </div>
          <div style="text-align:right; flex-shrink:0;">
            <div class="admin-order-amount">${escapeHtml(formatRupiah(order.total_amount))}</div>
            <span class="badge ${isPaid ? 'badge-paid' : 'badge-unpaid'}" style="margin-top:4px;">
              ${isPaid ? 'LUNAS' : 'BELUM LUNAS'}
            </span>
          </div>
        </div>

        <div style="font-size:0.88rem;">
          <div>${escapeHtml(order.address)}</div>
          ${order.items_summary ? `<div style="color:var(--ink-secondary); margin-top:3px;">${escapeHtml(order.items_summary)}</div>` : ''}
          ${order.notes ? `<div style="color:var(--ink-muted); font-size:0.8rem; margin-top:3px;">Catatan: ${escapeHtml(order.notes)}</div>` : ''}
        </div>

        ${isConfirmDelete
          ? `<div class="confirm-inline danger">
              <span>Hapus pesanan ${escapeHtml(order.order_code)}?</span>
              <div class="confirm-inline-actions">
                <button type="button" class="btn btn-sm btn-outline" data-admin-action="cancel-delete" data-id="${order.id}">Batal</button>
                <button type="button" class="btn btn-sm btn-danger-solid" data-admin-action="confirm-delete" data-id="${order.id}">Ya, Hapus</button>
              </div>
            </div>`
          : `<div class="admin-order-actions">
              <button type="button" class="btn btn-sm ${isPaid ? 'btn-unpaid-toggle' : 'btn-paid-toggle'}" data-admin-action="toggle-payment" data-id="${order.id}">
                ${isPaid ? 'Set Belum Lunas' : 'Tandai Lunas'}
              </button>
              ${isDone
                ? `<button type="button" class="btn btn-sm btn-outline" data-admin-action="undo-complete" data-id="${order.id}">Kembalikan</button>`
                : ''}
              <button type="button" class="btn btn-sm btn-ghost" data-admin-action="edit" data-id="${order.id}" style="margin-left:auto;">Edit</button>
              <button type="button" class="btn btn-sm btn-danger" data-admin-action="ask-delete" data-id="${order.id}">Hapus</button>
            </div>`}
      </article>
    `;
  }

  function renderOrderModalHtml() {
    if (!orderModalOpen) return '';
    const coordsReady = hasDraftCoords();
    const { sum: autoTotal } = computeItemsTotals(formDraft.items);

    return `
      <div class="modal-backdrop" id="order-modal-backdrop" role="presentation">
        <div class="modal-dialog" role="dialog" aria-modal="true" aria-labelledby="order-modal-title">
          <div class="modal-header">
            <div>
              <h3 id="order-modal-title">${editingId ? 'Edit Pesanan' : 'Tambah Pesanan Baru'}</h3>
              <p class="modal-subtitle">Lengkapi 3 bagian di bawah. Rute jalan Kurir dihitung otomatis.</p>
            </div>
            <button type="button" class="btn-icon-close" id="btn-close-order-modal" aria-label="Tutup form pesanan" ${formBusy ? 'disabled' : ''}>×</button>
          </div>

          <form id="order-form" class="modal-form">
            <div class="modal-body">
              <!-- Bagian 1: Data Pelanggan -->
              <section class="form-step-card">
                <div class="form-step-head">
                  <span class="form-step-num">1</span>
                  <div>
                    <h4>Data Pelanggan</h4>
                    <p>Nama penerima & kontak WhatsApp untuk kurir.</p>
                  </div>
                </div>
                <div class="form-row-2">
                  <div class="field">
                    <label for="order-name">Nama Pelanggan *</label>
                    <input id="order-name" class="input" type="text" required maxlength="100" value="${escapeHtml(formDraft.customer_name)}" placeholder="cth. Budi Santoso">
                  </div>
                  <div class="field">
                    <label for="order-phone">No. HP / WA</label>
                    <input id="order-phone" class="input" type="tel" maxlength="24" value="${escapeHtml(formDraft.customer_phone)}" placeholder="0812...">
                  </div>
                </div>
              </section>

              <!-- Bagian 2: Rincian Item & Pembayaran -->
              <section class="form-step-card">
                <div class="form-step-head">
                  <span class="form-step-num">2</span>
                  <div>
                    <h4>Rincian Item & Pembayaran</h4>
                    <p>Tambahkan menu satu per satu atau aktifkan input total manual.</p>
                  </div>
                </div>

                <div class="items-editor" id="order-items-editor">
                  ${formDraft.items.map((item, idx) => {
                    const qty = Math.max(1, Number.parseInt(item.qty, 10) || 1);
                    const priceStr = String(item.unit_price ?? '').trim();
                    const subtotal = priceStr !== '' && Number.isFinite(Number(priceStr)) && Number(priceStr) >= 0
                      ? qty * Math.round(Number(priceStr))
                      : 0;
                    return `
                      <div class="item-row" data-item-index="${idx}">
                        <div class="field item-col-name">
                          <label for="item-name-${idx}" class="${idx > 0 ? 'sr-only' : ''}">Nama Menu</label>
                          <input id="item-name-${idx}" class="input" type="text" maxlength="80" data-item-field="name" data-item-idx="${idx}" value="${escapeHtml(item.name)}" placeholder="cth. Nasi Goreng Spesial">
                        </div>
                        <div class="field item-col-qty">
                          <label for="item-qty-${idx}" class="${idx > 0 ? 'sr-only' : ''}">Qty</label>
                          <input id="item-qty-${idx}" class="input tabular" type="number" min="1" max="999" step="1" data-item-field="qty" data-item-idx="${idx}" value="${escapeHtml(item.qty)}">
                        </div>
                        <div class="field item-col-price">
                          <label for="item-price-${idx}" class="${idx > 0 ? 'sr-only' : ''}">Harga Satuan (Rp)</label>
                          <input id="item-price-${idx}" class="input tabular" type="number" min="0" step="100" data-item-field="unit_price" data-item-idx="${idx}" value="${escapeHtml(item.unit_price)}" placeholder="25000">
                        </div>
                        <div class="item-subtotal-wrap">
                          <span class="item-subtotal tabular" data-item-subtotal="${idx}">${escapeHtml(formatRupiah(subtotal))}</span>
                          <button type="button" class="btn-icon-remove" data-item-remove="${idx}" aria-label="Hapus item" title="Hapus item">×</button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>

                <div class="items-toolbar">
                  <button type="button" class="btn btn-sm btn-outline" id="btn-add-item">+ Tambah Item</button>
                  <button type="button" class="btn btn-sm btn-ghost" id="btn-toggle-manual-total">
                    ${formDraft.manual_total_mode ? 'Hitung Otomatis dari Item' : 'Input Total Manual'}
                  </button>
                </div>

                <div class="total-display-bar">
                  ${formDraft.manual_total_mode
                    ? `<div class="field" style="flex:1; min-width:180px;">
                        <label for="order-amount">Total Bayar Manual (Rp) *</label>
                        <input id="order-amount" class="input tabular" type="number" min="0" step="100" required value="${escapeHtml(formDraft.manual_total)}" placeholder="50000">
                      </div>`
                    : `<div class="total-auto-readout">
                        <span class="total-auto-label">Total Otomatis</span>
                        <strong class="total-auto-value tabular" id="order-auto-total-value">${escapeHtml(formatRupiah(autoTotal))}</strong>
                      </div>`}
                </div>

                <div class="field" style="margin-top: 12px;">
                  <label>Status Pembayaran</label>
                  <div class="pay-toggle-group" role="group" aria-label="Status pembayaran">
                    <button type="button" class="pay-toggle-btn is-unpaid ${formDraft.payment_status === 'BELUM_LUNAS' ? 'active' : ''}" data-pay-choice="BELUM_LUNAS" aria-pressed="${formDraft.payment_status === 'BELUM_LUNAS'}">
                      Belum Lunas (COD)
                    </button>
                    <button type="button" class="pay-toggle-btn is-paid ${formDraft.payment_status === 'LUNAS' ? 'active' : ''}" data-pay-choice="LUNAS" aria-pressed="${formDraft.payment_status === 'LUNAS'}">
                      Lunas
                    </button>
                  </div>
                </div>
              </section>

              <!-- Bagian 3: Lokasi Pengantaran -->
              <section class="form-step-card">
                <div class="form-step-head">
                  <span class="form-step-num">3</span>
                  <div>
                    <h4>Lokasi Pengantaran</h4>
                    <p>Tempel link Google Maps / koordinat agar urutan rute jalan akurat.</p>
                  </div>
                </div>

                <div class="field">
                  <label for="order-maps-input">Tempel Link / Koordinat Google Maps</label>
                  <div class="input-inline">
                    <input id="order-maps-input" class="input" type="text" value="${escapeHtml(formDraft.maps_input)}" placeholder="maps.app.goo.gl/... atau -6.2615, 106.8142">
                    <button type="button" class="btn btn-outline" id="btn-parse-order-maps" ${parseMapsBusy ? 'disabled' : ''}>
                      ${parseMapsBusy ? 'Membaca...' : 'Ambil Titik'}
                    </button>
                  </div>
                  <div class="coord-status-row">
                    <span class="coord-status ${coordsReady ? 'ready' : 'empty'}" id="order-coord-status">
                      ${coordsReady
                        ? `✓ Titik siap (${escapeHtml(Number(formDraft.lat).toFixed(4))}, ${escapeHtml(Number(formDraft.lng).toFixed(4))})`
                        : 'Belum ada titik peta'}
                    </span>
                    ${coordsReady
                      ? `<button type="button" class="btn btn-sm btn-ghost" id="btn-clear-coords">Hapus Titik</button>`
                      : ''}
                  </div>
                  <p id="order-maps-feedback" class="field-hint" ${orderMapsFeedback ? `style="color: ${feedbackColor(orderMapsFeedback.type)}"` : 'hidden'}>${escapeHtml(orderMapsFeedback?.text || '')}</p>
                </div>

                <div class="field" style="margin-top:10px;">
                  <label for="order-address">Alamat Lengkap *</label>
                  <div class="input-inline">
                    <input id="order-address" class="input" type="text" required maxlength="300" value="${escapeHtml(formDraft.address)}" placeholder="Jl. ...">
                    <button type="button" class="btn btn-outline" id="btn-geocode-order">Cari Alamat</button>
                  </div>
                  ${geocodeResults.length > 0
                    ? `<div class="geocode-results">
                        ${geocodeResults.map((item, idx) => `
                          <button type="button" class="geocode-item" data-geo-pick="${idx}">
                            ${escapeHtml(item.display_name)}
                          </button>
                        `).join('')}
                      </div>`
                    : ''}
                </div>

                <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
                  <button type="button" class="btn btn-sm btn-outline" id="btn-toggle-order-map">
                    ${orderPickerOpen ? 'Sembunyikan Peta' : 'Pilih / Geser Pin di Peta'}
                  </button>
                </div>

                ${orderPickerOpen
                  ? `<div class="map-shell" style="margin-top:10px; margin-bottom:0;">
                      <div id="admin-order-map" class="map-canvas small"></div>
                    </div>`
                  : ''}

                <details class="coord-accordion" ${coordAccordionOpen ? 'open' : ''}>
                  <summary>Koordinat Manual (Lat / Lng)</summary>
                  <div class="form-row-2" style="margin-top:10px;">
                    <div class="field">
                      <label for="order-lat">Latitude</label>
                      <input id="order-lat" class="input tabular" type="text" inputmode="decimal" value="${escapeHtml(formDraft.lat)}" placeholder="-6.2615">
                    </div>
                    <div class="field">
                      <label for="order-lng">Longitude</label>
                      <input id="order-lng" class="input tabular" type="text" inputmode="decimal" value="${escapeHtml(formDraft.lng)}" placeholder="106.8142">
                    </div>
                  </div>
                </details>

                <div class="field" style="margin-top:10px;">
                  <label for="order-notes">Catatan Kurir</label>
                  <textarea id="order-notes" class="textarea" maxlength="300" placeholder="Patokan rumah, pagar, level pedas...">${escapeHtml(formDraft.notes)}</textarea>
                </div>
              </section>
            </div>

            <div class="modal-footer">
              <div class="form-summary-bar" id="order-form-summary">${escapeHtml(buildFormSummaryText())}</div>
              <div class="modal-footer-actions">
                <button type="button" class="btn btn-outline" id="btn-cancel-order-modal" ${formBusy ? 'disabled' : ''}>Batal</button>
                <button type="submit" class="btn btn-primary" ${formBusy ? 'disabled' : ''}>
                  ${formBusy ? 'Menyimpan...' : editingId ? 'Simpan Perubahan' : 'Simpan Pesanan'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderDashboard({ preserveModal = false } = {}) {
    const state = getState();
    const { store, summary } = state;
    const orders = getFilteredOrders();
    const lanList = networkInfo?.lan || [];

    if (preserveModal && orderModalOpen && container.querySelector('#order-modal-backdrop')) {
      const statsArea = container.querySelector('#admin-stats-area');
      if (statsArea) {
        statsArea.innerHTML = renderStatsHtml(summary);
      }
      const listArea = container.querySelector('#admin-order-list');
      if (listArea) {
        listArea.innerHTML = orders.length > 0
          ? orders.map(renderOrderRow).join('')
          : `<div class="empty-state">
              <h3>Tidak ada pesanan yang cocok</h3>
              <p>Tekan tombol <strong>+ Tambah Pesanan</strong> atau ubah kata kunci pencarian.</p>
            </div>`;
      }
      return;
    }

    let restoreFocusId = null;
    let restoreSelStart = null;
    let restoreSelEnd = null;
    const activeEl = document.activeElement;
    if (
      activeEl &&
      container.contains(activeEl) &&
      activeEl.id &&
      (activeEl.id === 'admin-search' || activeEl.closest('.admin-settings-grid'))
    ) {
      restoreFocusId = activeEl.id;
      try {
        restoreSelStart = activeEl.selectionStart;
        restoreSelEnd = activeEl.selectionEnd;
      } catch {
        // abaikan elemen non-text
      }
    }

    destroyOrderMap();
    destroyStoreMap();
    updateBodyScrollLock();

    const existingLiveShell = courierMapOpen ? container.querySelector('#admin-live-map-shell') : null;
    const hadLiveCanvas = Boolean(existingLiveShell?.querySelector('#admin-live-map-canvas'));
    if (!courierMapOpen) destroyCourierLiveMap();

    container.innerHTML = `
      <div class="admin-topbar">
        <h2 class="admin-topbar-title">Panel Admin ${escapeHtml(store?.store_name || 'KAS Food')}</h2>
        <div class="admin-topbar-actions">
          ${renderCourierLiveChipHtml()}
          <button type="button" class="btn btn-primary" id="btn-open-new-order">+ Tambah Pesanan</button>
          <button type="button" class="btn btn-sm btn-outline" id="admin-logout-btn">Kunci Admin</button>
        </div>
      </div>

      ${renderCourierLivePanelHtml()}

      <div class="stats-grid" id="admin-stats-area">
        ${renderStatsHtml(summary)}
      </div>

      <div class="admin-full-layout">
        <div class="admin-main">
          <div class="admin-search-row">
            <input id="admin-search" class="input" type="search" placeholder="Cari nama, kode, atau alamat..." value="${escapeHtml(searchQuery)}">
            <div class="filter-strip" role="tablist" aria-label="Filter pesanan">
              ${[
                ['all', 'Semua'],
                ['active', 'Belum Diantar'],
                ['completed', 'Selesai'],
                ['unpaid', 'Belum Lunas'],
                ['paid', 'Lunas'],
              ].map(([key, label]) => `
                <button type="button" class="filter-chip ${filter === key ? 'active' : ''}" data-filter="${key}">${label}</button>
              `).join('')}
            </div>
          </div>

          <div class="admin-order-list" id="admin-order-list">
            ${orders.length > 0
              ? orders.map(renderOrderRow).join('')
              : `<div class="empty-state">
                  <h3>Tidak ada pesanan yang cocok</h3>
                  <p>Tekan tombol <strong>+ Tambah Pesanan</strong> untuk mencatat pesanan baru.</p>
                </div>`}
          </div>
        </div>

        <aside class="admin-settings-grid" aria-label="Pengaturan toko dan sistem">
          <!-- Info Koneksi HP (Online & Wi-Fi Lokal) -->
          <div class="card">
            <button type="button" class="collapsible-header" data-toggle-panel="lan">
              <span>Akses HP Kurir (Link Online / Wi-Fi)</span>
              <span>${openPanel === 'lan' ? '−' : '+'}</span>
            </button>
            ${openPanel === 'lan'
              ? `<div class="collapsible-body">
                  <p class="field-hint" style="margin:0;">Bagikan link ini ke HP Kurir. Kurir wajib memasukkan PIN Kurir untuk melihat data pengantaran:</p>
                  <div class="lan-url-list" style="margin-top:8px;">
                    <div class="lan-url-item">
                      <span class="lan-url-text">${escapeHtml(`${getSiteBaseUrl()}/#kurir`)}</span>
                      <button type="button" class="btn btn-sm btn-outline" data-copy-url="${escapeHtml(`${getSiteBaseUrl()}/#kurir`)}">Salin</button>
                    </div>
                  </div>
                  ${networkInfo?.mode === 'local'
                    ? `<hr class="subtle-divider">
                        <p class="field-hint" style="margin:0;">Alternatif lewat Wi-Fi toko yang sama (tanpa internet):</p>
                        ${lanList.length > 0
                          ? `<div class="lan-url-list">
                              ${lanList.map((item) => `
                                <div class="lan-url-item">
                                  <span class="lan-url-text">${escapeHtml(item.url)}/#kurir</span>
                                  <button type="button" class="btn btn-sm btn-outline" data-copy-url="${escapeHtml(`${item.url}/#kurir`)}">Salin</button>
                                </div>
                              `).join('')}
                            </div>`
                          : `<p class="field-hint" style="margin-top:6px;">Alamat LAN belum terdeteksi (port ${escapeHtml(networkInfo?.port || 3000)}).</p>`}
                      `
                    : `<p class="field-hint" style="margin-top:10px;">Link online ini aktif di internet manapun (data tersimpan terenkripsi-akses di server cloud). Tetap jaga kerahasiaan PIN Kurir.</p>`}
                </div>`
              : ''}
          </div>

          <!-- Pengaturan Titik Toko -->
          <div class="card">
            <button type="button" class="collapsible-header" data-toggle-panel="store">
              <span>Pengaturan Titik Toko</span>
              <span>${openPanel === 'store' ? '−' : '+'}</span>
            </button>
            ${openPanel === 'store'
              ? `<div class="collapsible-body">
                  <form id="store-form" class="form-stack">
                    <div class="field">
                      <label for="store-name">Nama Toko</label>
                      <input id="store-name" class="input" type="text" required maxlength="80" value="${escapeHtml(store?.store_name || '')}">
                    </div>
                    <div class="field">
                      <label for="store-maps-input">Tempel Link / Koordinat Google Maps</label>
                      <div class="input-inline">
                        <input id="store-maps-input" class="input" type="text" value="${escapeHtml(storeMapsInputValue)}" placeholder="maps.app.goo.gl/... atau -6.2615, 106.8142">
                        <button type="button" class="btn btn-outline" id="btn-parse-store-maps" ${parseStoreMapsBusy ? 'disabled' : ''}>
                          ${parseStoreMapsBusy ? 'Membaca...' : 'Ambil Titik'}
                        </button>
                      </div>
                      <p id="store-maps-feedback" class="field-hint" ${storeMapsFeedback ? `style="color: ${feedbackColor(storeMapsFeedback.type)}"` : 'hidden'}>${escapeHtml(storeMapsFeedback?.text || '')}</p>
                    </div>
                    <div class="field">
                      <label for="store-address">Alamat Toko (Titik Awal Kurir)</label>
                      <div class="input-inline">
                        <input id="store-address" class="input" type="text" required maxlength="300" value="${escapeHtml(store?.store_address || '')}">
                        <button type="button" class="btn btn-outline" id="btn-geocode-store">Cari</button>
                      </div>
                      ${storeGeocodeResults.length > 0
                        ? `<div class="geocode-results">
                            ${storeGeocodeResults.map((item, idx) => `
                              <button type="button" class="geocode-item" data-store-geo-pick="${idx}">
                                ${escapeHtml(item.display_name)}
                              </button>
                            `).join('')}
                          </div>`
                        : ''}
                    </div>
                    <button type="button" class="btn btn-sm btn-outline" id="btn-toggle-store-map">
                      ${storePickerOpen ? 'Sembunyikan Peta Toko' : 'Atur Pin Toko di Peta'}
                    </button>
                    ${storePickerOpen
                      ? `<div class="map-shell" style="margin-bottom:0;">
                          <div id="admin-store-map" class="map-canvas small"></div>
                        </div>`
                      : ''}
                    <div class="form-row-2">
                      <div class="field">
                        <label for="store-lat">Latitude Toko</label>
                        <input id="store-lat" class="input tabular" type="text" required value="${escapeHtml(store?.lat ?? '')}">
                      </div>
                      <div class="field">
                        <label for="store-lng">Longitude Toko</label>
                        <input id="store-lng" class="input tabular" type="text" required value="${escapeHtml(store?.lng ?? '')}">
                      </div>
                    </div>
                    <button type="submit" class="btn btn-primary btn-block" ${storeBusy ? 'disabled' : ''}>
                      ${storeBusy ? 'Menyimpan...' : 'Simpan Lokasi Toko'}
                    </button>
                  </form>
                </div>`
              : ''}
          </div>

          <!-- Keamanan, Suara & Ganti PIN -->
          <div class="card">
            <button type="button" class="collapsible-header" data-toggle-panel="pin">
              <span>Keamanan, Suara & Ganti PIN</span>
              <span>${openPanel === 'pin' ? '−' : '+'}</span>
            </button>
            ${openPanel === 'pin'
              ? `<div class="collapsible-body">
                  <div class="sound-settings-box">
                    <div>
                      <strong>Suara Notifikasi & Pesan Suara</strong>
                      <p class="field-hint" style="margin-top:2px;">Uji nada & suara Bahasa Indonesia pada perangkat ini.</p>
                    </div>
                    <button type="button" class="btn btn-sm btn-outline" id="btn-test-sound-admin">Tes Suara</button>
                  </div>
                  <hr class="subtle-divider">
                  <form id="change-pin-form" class="form-stack" autocomplete="off">
                    <strong style="font-size:0.92rem;">Ganti PIN Admin</strong>
                    <div class="field">
                      <label for="current-pin">PIN Admin Saat Ini</label>
                      <input id="current-pin" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <div class="field">
                      <label for="new-pin">PIN Admin Baru (6–8 digit)</label>
                      <input id="new-pin" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <div class="field">
                      <label for="confirm-new-pin">Ulangi PIN Admin Baru</label>
                      <input id="confirm-new-pin" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <button type="submit" class="btn btn-outline btn-block" ${pinBusy ? 'disabled' : ''}>
                      ${pinBusy ? 'Menyimpan...' : 'Perbarui PIN Admin'}
                    </button>
                  </form>
                  <hr class="subtle-divider">
                  <form id="change-courier-pin-form" class="form-stack" autocomplete="off">
                    <strong style="font-size:0.92rem;">Ganti PIN Kurir</strong>
                    <p class="field-hint" style="margin:0;">Mengganti PIN Kurir otomatis mengeluarkan (mencabut) semua sesi Kurir yang sedang login di HP manapun.</p>
                    <div class="field">
                      <label for="courier-admin-pin-confirm">Konfirmasi PIN Admin Anda</label>
                      <input id="courier-admin-pin-confirm" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <div class="field">
                      <label for="courier-new-pin">PIN Kurir Baru (6–8 digit)</label>
                      <input id="courier-new-pin" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <div class="field">
                      <label for="courier-confirm-pin">Ulangi PIN Kurir Baru</label>
                      <input id="courier-confirm-pin" class="input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required>
                    </div>
                    <button type="submit" class="btn btn-outline btn-block" ${courierPinBusy ? 'disabled' : ''}>
                      ${courierPinBusy ? 'Menyimpan...' : 'Perbarui PIN Kurir'}
                    </button>
                  </form>
                </div>`
              : ''}
          </div>
        </aside>
      </div>

      ${renderOrderModalHtml()}
    `;

    if (courierMapOpen && hadLiveCanvas && courierLiveMap) {
      const newShell = container.querySelector('#admin-live-map-shell');
      if (newShell) newShell.replaceWith(existingLiveShell);
      void updateCourierLiveMarker(lastCourierLive, { fit: false });
    } else if (courierMapOpen) {
      void mountCourierLiveMap();
    }

    if (orderModalOpen && orderPickerOpen) mountOrderPicker();
    if (storePickerOpen && openPanel === 'store') mountStorePicker();

    if (restoreFocusId && !orderModalOpen) {
      const nextEl = container.querySelector(`#${restoreFocusId}`);
      if (nextEl) {
        nextEl.focus({ preventScroll: true });
        if (restoreSelStart !== null && typeof nextEl.setSelectionRange === 'function') {
          try { nextEl.setSelectionRange(restoreSelStart, restoreSelEnd); } catch { /* abaikan */ }
        }
      }
    }
  }

  function render({ flashId = null, forceFull = false } = {}) {
    lastFlashId = flashId;
    if (!auth.loaded) {
      container.innerHTML = `<div class="empty-state"><p>Memeriksa akses Admin...</p></div>`;
      return;
    }
    if (!auth.authenticated) {
      orderModalOpen = false;
      updateBodyScrollLock();
      renderAuthGate();
      return;
    }
    renderDashboard({ preserveModal: !forceFull && orderModalOpen });
  }

  function captureFormDraft() {
    const nameEl = container.querySelector('#order-name');
    if (!nameEl) return;

    const itemRows = [...container.querySelectorAll('[data-item-index]')];
    const items = itemRows.length > 0
      ? itemRows.map((row) => {
          const idx = row.dataset.itemIndex;
          return {
            name: container.querySelector(`#item-name-${idx}`)?.value || '',
            qty: container.querySelector(`#item-qty-${idx}`)?.value || '1',
            unit_price: container.querySelector(`#item-price-${idx}`)?.value || '',
          };
        })
      : formDraft.items;

    const accordionEl = container.querySelector('.coord-accordion');
    if (accordionEl) {
      coordAccordionOpen = accordionEl.open;
    }

    formDraft = {
      ...formDraft,
      customer_name: nameEl.value,
      customer_phone: container.querySelector('#order-phone')?.value || '',
      items,
      manual_total: formDraft.manual_total_mode
        ? (container.querySelector('#order-amount')?.value ?? formDraft.manual_total)
        : formDraft.manual_total,
      address: container.querySelector('#order-address')?.value || '',
      maps_input: container.querySelector('#order-maps-input')?.value || '',
      lat: container.querySelector('#order-lat')?.value || '',
      lng: container.querySelector('#order-lng')?.value || '',
      notes: container.querySelector('#order-notes')?.value || '',
    };
  }

  function resetOrderMapsParseState() {
    parseOrderSeq += 1;
    parseMapsBusy = false;
    orderMapsFeedback = null;
    lastAutoParsedOrderMaps = '';
  }

  function openNewOrderModal() {
    editingId = null;
    formDraft = createEmptyDraft();
    geocodeResults = [];
    orderPickerOpen = false;
    coordAccordionOpen = false;
    resetOrderMapsParseState();
    orderModalOpen = true;
    render({ forceFull: true });
    setTimeout(() => container.querySelector('#order-name')?.focus(), 40);
  }

  function closeOrderModal() {
    if (formBusy) return;
    resetOrderMapsParseState();
    orderModalOpen = false;
    editingId = null;
    geocodeResults = [];
    orderPickerOpen = false;
    coordAccordionOpen = false;
    destroyOrderMap();
    updateBodyScrollLock();
    render({ forceFull: true });
  }

  function openEditOrderModal(order) {
    editingId = order.id;
    const parsedItems = parseItemsJson(order.items_json);
    let items = [];
    let manualMode = false;

    if (parsedItems.length > 0) {
      items = parsedItems;
      const anyMissingPrice = items.some((it) => String(it.unit_price ?? '').trim() === '');
      manualMode = anyMissingPrice;
    } else if (order.items_summary) {
      items = [{ name: order.items_summary, qty: '1', unit_price: '' }];
      manualMode = Number(order.total_amount) > 0;
    } else {
      items = [createEmptyItem()];
      manualMode = Number(order.total_amount) > 0;
    }

    formDraft = {
      customer_name: order.customer_name,
      customer_phone: order.customer_phone || '',
      items,
      manual_total_mode: manualMode,
      manual_total: manualMode ? String(order.total_amount) : '',
      address: order.address,
      maps_input: '',
      lat: hasCoords(order) ? String(order.lat) : '',
      lng: hasCoords(order) ? String(order.lng) : '',
      payment_status: order.payment_status,
      notes: order.notes || '',
    };
    geocodeResults = [];
    orderPickerOpen = false;
    coordAccordionOpen = false;
    resetOrderMapsParseState();
    orderModalOpen = true;
    render({ forceFull: true });
    setTimeout(() => container.querySelector('#order-name')?.focus(), 40);
  }

  function feedbackColor(type) {
    if (type === 'error') return 'var(--danger)';
    if (type === 'success') return 'var(--paid-ink)';
    return 'var(--ink-secondary)';
  }

  function renderMapsFeedbackEl(elId, feedback) {
    const el = container.querySelector(`#${elId}`);
    if (!el) return;
    if (!feedback || !feedback.text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = feedback.text;
    el.style.color = feedbackColor(feedback.type);
    el.style.fontWeight = feedback.type === 'error' ? '600' : '500';
  }

  // Update tampilan lokasi tanpa membangun ulang seluruh modal (keyboard/fokus tetap aman).
  function renderOrderMapsLiveStatus() {
    const btn = container.querySelector('#btn-parse-order-maps');
    if (btn) {
      btn.disabled = parseMapsBusy;
      btn.textContent = parseMapsBusy ? 'Membaca...' : 'Ambil Titik';
    }
    const mapsEl = container.querySelector('#order-maps-input');
    if (mapsEl && document.activeElement !== mapsEl && mapsEl.value !== (formDraft.maps_input || '')) {
      mapsEl.value = formDraft.maps_input || '';
    }
    const latEl = container.querySelector('#order-lat');
    const lngEl = container.querySelector('#order-lng');
    if (latEl) latEl.value = formDraft.lat ?? '';
    if (lngEl) lngEl.value = formDraft.lng ?? '';

    syncLiveOrderFormMetrics();

    const statusRow = container.querySelector('.coord-status-row');
    if (statusRow) {
      const clearBtn = statusRow.querySelector('#btn-clear-coords');
      if (hasDraftCoords() && !clearBtn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm btn-ghost';
        b.id = 'btn-clear-coords';
        b.textContent = 'Hapus Titik';
        statusRow.appendChild(b);
      } else if (!hasDraftCoords() && clearBtn) {
        clearBtn.remove();
      }
    }
    renderMapsFeedbackEl('order-maps-feedback', orderMapsFeedback);
  }

  function syncOrderMapToDraft() {
    if (!orderPickerOpen || !hasDraftCoords()) return;
    const lat = Number(formDraft.lat);
    const lng = Number(formDraft.lng);
    if (orderMap && orderMarker) {
      orderMarker.setLatLng([lat, lng]);
      orderMap.setView([lat, lng], Math.max(Number(orderMap.getZoom()) || 15, 16));
    } else {
      mountOrderPicker();
    }
  }

  function renderStoreMapsLiveStatus() {
    const btn = container.querySelector('#btn-parse-store-maps');
    if (btn) {
      btn.disabled = parseStoreMapsBusy;
      btn.textContent = parseStoreMapsBusy ? 'Membaca...' : 'Ambil Titik';
    }
    const inputEl = container.querySelector('#store-maps-input');
    if (inputEl && document.activeElement !== inputEl && inputEl.value !== storeMapsInputValue) {
      inputEl.value = storeMapsInputValue;
    }
    renderMapsFeedbackEl('store-maps-feedback', storeMapsFeedback);
  }

  function syncStoreMapToInputs() {
    const li = container.querySelector('#store-lat');
    const lgi = container.querySelector('#store-lng');
    const lat = Number(String(li?.value || '').trim());
    const lng = Number(String(lgi?.value || '').trim());
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !li?.value || !lgi?.value) return;
    if (storePickerOpen && storeMap && storeMarker) {
      storeMarker.setLatLng([lat, lng]);
      storeMap.setView([lat, lng], Math.max(Number(storeMap.getZoom()) || 15, 16));
    } else if (storePickerOpen) {
      mountStorePicker();
    }
  }

  async function handleParseOrderMaps(inputText) {
    captureFormDraft();
    const inputEl = container.querySelector('#order-maps-input');
    const raw = String(inputEl ? inputEl.value : (inputText ?? formDraft.maps_input ?? '')).trim();
    if (!raw) {
      orderMapsFeedback = { type: 'error', text: 'Tempel link atau koordinat Google Maps terlebih dahulu.' };
      renderOrderMapsLiveStatus();
      showToast('Tempel link atau koordinat Google Maps terlebih dahulu.', 'error');
      return;
    }
    // Cegah request dobel untuk input yang sama yang sedang berjalan.
    if (parseMapsBusy && raw === activeOrderParseRaw) return;

    const seq = ++parseOrderSeq;
    activeOrderParseRaw = raw;
    const hadCoordsBefore = hasDraftCoords();
    formDraft.maps_input = raw;
    if (inputEl) inputEl.value = raw;
    parseMapsBusy = true;
    orderMapsFeedback = { type: 'info', text: 'Membaca koordinat dari Google Maps... mohon tunggu.' };
    renderOrderMapsLiveStatus();
    try {
      const res = await api.parseMapsLink(raw);
      if (seq !== parseOrderSeq || !orderModalOpen) return;
      formDraft.maps_input = raw;
      formDraft.lat = Number(res.lat).toFixed(6);
      formDraft.lng = Number(res.lng).toFixed(6);
      const sourceLabel =
        res.source === 'shortlink'
          ? 'link pendek'
          : res.source === 'direct'
            ? 'koordinat'
            : 'tempat Google Maps';
      orderMapsFeedback = {
        type: 'success',
        text: `✓ Titik ditemukan dari ${sourceLabel}: ${formDraft.lat}, ${formDraft.lng}. Cek pin di peta bila perlu.`,
      };
      renderOrderMapsLiveStatus();
      syncOrderMapToDraft();
      showToast(`Titik ditemukan: ${formDraft.lat}, ${formDraft.lng}`, 'paid');
    } catch (err) {
      if (seq !== parseOrderSeq || !orderModalOpen) return;
      const msg = err?.message || 'Gagal membaca titik dari link tersebut.';
      orderMapsFeedback = {
        type: 'error',
        text: hadCoordsBefore
          ? `${msg} (Titik sebelumnya masih terpasang — periksa dulu sebelum menyimpan.)`
          : msg,
      };
      renderOrderMapsLiveStatus();
      showToast(msg, 'error');
    } finally {
      if (seq === parseOrderSeq) {
        parseMapsBusy = false;
        activeOrderParseRaw = '';
        renderOrderMapsLiveStatus();
      }
    }
  }

  async function handleParseStoreMaps(inputText) {
    const inputEl = container.querySelector('#store-maps-input');
    const raw = String(inputEl ? inputEl.value : (inputText ?? '')).trim();
    if (!raw) {
      storeMapsFeedback = { type: 'error', text: 'Tempel link atau koordinat Google Maps toko terlebih dahulu.' };
      renderStoreMapsLiveStatus();
      showToast('Tempel link atau koordinat Google Maps toko terlebih dahulu.', 'error');
      return;
    }
    if (parseStoreMapsBusy && raw === activeStoreParseRaw) return;

    const seq = ++parseStoreSeq;
    activeStoreParseRaw = raw;
    storeMapsInputValue = raw;
    parseStoreMapsBusy = true;
    storeMapsFeedback = { type: 'info', text: 'Membaca titik lokasi toko dari Google Maps... mohon tunggu.' };
    renderStoreMapsLiveStatus();
    try {
      const res = await api.parseMapsLink(raw);
      if (seq !== parseStoreSeq) return;
      const latStr = Number(res.lat).toFixed(6);
      const lngStr = Number(res.lng).toFixed(6);
      const li = container.querySelector('#store-lat');
      const lgi = container.querySelector('#store-lng');
      if (li) li.value = latStr;
      if (lgi) lgi.value = lngStr;
      if (inputEl) inputEl.value = raw;
      storeMapsFeedback = {
        type: 'success',
        text: `✓ Titik toko ditemukan: ${latStr}, ${lngStr}. Klik "Simpan Lokasi Toko" untuk menyimpan.`,
      };
      renderStoreMapsLiveStatus();
      syncStoreMapToInputs();
      showToast(`Titik toko ditemukan: ${latStr}, ${lngStr}. Klik "Simpan Lokasi Toko".`, 'paid');
    } catch (err) {
      if (seq !== parseStoreSeq) return;
      const msg = err?.message || 'Gagal membaca titik toko dari link tersebut.';
      storeMapsFeedback = { type: 'error', text: `${msg} Koordinat toko tidak diubah.` };
      renderStoreMapsLiveStatus();
      showToast(msg, 'error');
    } finally {
      if (seq === parseStoreSeq) {
        parseStoreMapsBusy = false;
        activeStoreParseRaw = '';
        renderStoreMapsLiveStatus();
      }
    }
  }

  function looksLikeMapsLinkOrCoord(text) {
    return (
      /^(?:https?:\/\/)?(?:maps\.app\.goo\.gl|share\.google|goo\.gl\/maps|(?:www\.)?google\.|maps\.google\.)/i.test(text) ||
      /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(text)
    );
  }

  // Event Paste: otomatis deteksi & parse link/koordinat Google Maps.
  // Membaca target.value (bukan hanya clipboardData) agar tetap terpicu pada keyboard HP
  // yang tidak mengisi clipboardData namun tetap memasukkan teks ke input.
  container.addEventListener('paste', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id !== 'order-maps-input' && target.id !== 'store-maps-input') return;
    setTimeout(() => {
      if (!target.isConnected) return;
      const pasted = String(target.value || '').trim();
      if (!pasted) return;
      if (target.id === 'order-maps-input') {
        if (pasted !== lastAutoParsedOrderMaps) {
          lastAutoParsedOrderMaps = pasted;
          handleParseOrderMaps(pasted);
        }
      } else {
        storeMapsInputValue = pasted;
        if (pasted !== lastAutoParsedStoreMaps) {
          lastAutoParsedStoreMaps = pasted;
          handleParseStoreMaps(pasted);
        }
      }
    }, 30);
  });

  // Jika user mengetik link lengkap manual lalu berpindah fokus (blur), bantu baca otomatis.
  container.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === 'order-maps-input') {
      const val = String(target.value || '').trim();
      if (val && val !== lastAutoParsedOrderMaps && looksLikeMapsLinkOrCoord(val)) {
        lastAutoParsedOrderMaps = val;
        handleParseOrderMaps(val);
      }
    } else if (target.id === 'store-maps-input') {
      const val = String(target.value || '').trim();
      storeMapsInputValue = val;
      if (val && val !== lastAutoParsedStoreMaps && looksLikeMapsLinkOrCoord(val)) {
        lastAutoParsedStoreMaps = val;
        handleParseStoreMaps(val);
      }
    }
  });

  // Tombol Escape untuk menutup modal
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && orderModalOpen && !formBusy) {
      closeOrderModal();
    }
  });

  container.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    event.preventDefault();

    if (form.id === 'admin-login-form') {
      const pin = container.querySelector('#auth-pin').value.trim();
      if (!/^\d{6,8}$/.test(pin)) {
        authError = 'PIN Admin harus 6–8 digit angka.';
        render({ forceFull: true });
        return;
      }
      authError = '';
      authBusy = true;
      render({ forceFull: true });
      try {
        await api.login(pin, 'admin');
        auth = { loaded: true, pin_configured: true, authenticated: true, role: 'admin' };
        await loadNetworkInfo();
        showToast('Berhasil masuk sebagai Admin Toko.', 'paid');
        onAuthChange?.({ role: 'admin' });
      } catch (err) {
        authError = err.message;
      } finally {
        authBusy = false;
        render({ forceFull: true });
      }
      return;
    }

    if (form.id === 'order-form') {
      captureFormDraft();
      const cleanItems = formDraft.items
        .map((item) => ({
          name: String(item.name || '').trim(),
          qty: Math.max(1, Number.parseInt(item.qty, 10) || 1),
          unit_price:
            String(item.unit_price ?? '').trim() === ''
              ? null
              : Math.round(Number(item.unit_price)),
        }))
        .filter((item) => item.name.length > 0);

      const latTrim = String(formDraft.lat ?? '').trim();
      const lngTrim = String(formDraft.lng ?? '').trim();
      const effectiveTotal = getEffectiveTotalAmount();

      const payload = {
        customer_name: formDraft.customer_name.trim(),
        customer_phone: formDraft.customer_phone.trim(),
        items: cleanItems,
        items_summary: formatItemsSummary(cleanItems),
        total_amount: effectiveTotal,
        address: formDraft.address.trim(),
        lat: latTrim === '' ? null : Number(latTrim),
        lng: lngTrim === '' ? null : Number(lngTrim),
        payment_status: formDraft.payment_status,
        notes: formDraft.notes.trim(),
      };

      formBusy = true;
      render({ forceFull: true });
      try {
        if (editingId) {
          const res = await api.updateOrder(editingId, payload);
          showToast(`Pesanan ${res.order.order_code} diperbarui.`, 'paid');
        } else {
          const res = await api.createOrder(payload);
          notifier?.notifyOrderCreated(res.order, { role: 'admin' });
          showToast(`Pesanan ${res.order.order_code} ditambahkan & dikirim ke Kurir.`, 'paid');
        }
        orderModalOpen = false;
        editingId = null;
        formDraft = createEmptyDraft();
        geocodeResults = [];
        orderPickerOpen = false;
        coordAccordionOpen = false;
        updateBodyScrollLock();
        await refreshData();
      } catch (err) {
        if (err.status === 401) {
          formBusy = false;
          lockSession('Sesi Admin berakhir. Silakan masuk kembali.');
          onAuthChange?.();
          return;
        } else {
          showToast(err.message, 'error');
        }
      } finally {
        formBusy = false;
        if (auth.authenticated) render({ forceFull: true });
      }
      return;
    }

    if (form.id === 'store-form') {
      const payload = {
        store_name: container.querySelector('#store-name').value.trim(),
        store_address: container.querySelector('#store-address').value.trim(),
        lat: Number(container.querySelector('#store-lat').value),
        lng: Number(container.querySelector('#store-lng').value),
      };
      storeBusy = true;
      render({ forceFull: true });
      try {
        await api.updateStore(payload);
        storeGeocodeResults = [];
        showToast('Titik awal toko diperbarui. Rute Kurir otomatis dihitung ulang.', 'paid');
        await refreshData();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        storeBusy = false;
        render({ forceFull: true });
      }
      return;
    }

    if (form.id === 'change-pin-form') {
      const currentPin = container.querySelector('#current-pin').value.trim();
      const newPin = container.querySelector('#new-pin').value.trim();
      const confirmPin = container.querySelector('#confirm-new-pin').value.trim();
      pinBusy = true;
      render({ forceFull: true });
      try {
        await api.changePin(currentPin, newPin, confirmPin);
        openPanel = null;
        showToast('PIN Admin berhasil diganti. Sesi Admin di perangkat lain telah dikunci.', 'paid');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        pinBusy = false;
        render({ forceFull: true });
      }
      return;
    }

    if (form.id === 'change-courier-pin-form') {
      const adminPin = container.querySelector('#courier-admin-pin-confirm').value.trim();
      const newCourierPin = container.querySelector('#courier-new-pin').value.trim();
      const confirmCourierPin = container.querySelector('#courier-confirm-pin').value.trim();
      courierPinBusy = true;
      render({ forceFull: true });
      try {
        await api.changeCourierPin(adminPin, newCourierPin, confirmCourierPin);
        openPanel = null;
        showToast('PIN Kurir berhasil diganti. Semua HP Kurir perlu login ulang dengan PIN baru.', 'paid');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        courierPinBusy = false;
        render({ forceFull: true });
      }
    }
  });

  container.addEventListener('input', (event) => {
    const target = event.target;
    if (target.id === 'admin-search') {
      searchQuery = target.value;
      const listEl = container.querySelector('#admin-order-list');
      if (listEl) {
        const orders = getFilteredOrders();
        listEl.innerHTML = orders.length > 0
          ? orders.map(renderOrderRow).join('')
          : `<div class="empty-state"><h3>Tidak ada pesanan yang cocok</h3><p>Coba kata kunci lain.</p></div>`;
      }
      return;
    }

    if (target.id === 'store-maps-input') {
      storeMapsInputValue = target.value;
      return;
    }

    if (orderModalOpen) {
      if (target.dataset?.itemField !== undefined) {
        const idx = Number(target.dataset.itemIdx);
        const field = target.dataset.itemField;
        if (formDraft.items[idx]) {
          formDraft.items[idx][field] = target.value;
          syncLiveOrderFormMetrics();
        }
        return;
      }

      if (target.id === 'order-amount') {
        formDraft.manual_total = target.value;
        syncLiveOrderFormMetrics();
        return;
      }

      if (target.id === 'order-lat' || target.id === 'order-lng' || target.id === 'order-maps-input') {
        captureFormDraft();
        syncLiveOrderFormMetrics();
        if (
          (target.id === 'order-lat' || target.id === 'order-lng') &&
          orderPickerOpen &&
          orderMap &&
          orderMarker &&
          hasDraftCoords()
        ) {
          orderMarker.setLatLng(Number(formDraft.lat), Number(formDraft.lng));
          orderMap.panTo([Number(formDraft.lat), Number(formDraft.lng)]);
        }
      }
    }
  });

  container.addEventListener('click', async (event) => {
    // Klik backdrop luar menutup modal
    if (event.target.id === 'order-modal-backdrop' && !formBusy) {
      closeOrderModal();
      return;
    }

    if (event.target.closest('[data-action="toggle-courier-map"]')) {
      courierMapOpen = !courierMapOpen;
      if (!courierMapOpen) destroyCourierLiveMap();
      render({ forceFull: true });
      return;
    }

    if (event.target.closest('[data-action="focus-courier"]')) {
      if (!courierMapOpen) {
        courierMapOpen = true;
        render({ forceFull: true });
      }
      await updateCourierLiveMarker(lastCourierLive, { fit: true });
      return;
    }

    if (event.target.closest('#btn-open-new-order')) {
      openNewOrderModal();
      return;
    }

    if (event.target.closest('#btn-close-order-modal') || event.target.closest('#btn-cancel-order-modal')) {
      closeOrderModal();
      return;
    }

    if (event.target.closest('#btn-test-sound-admin')) {
      await notifier?.testSound();
      showToast('Tes suara diputar.', 'paid');
      return;
    }

    if (event.target.closest('#admin-logout-btn')) {
      try {
        await api.logout('admin');
      } catch { /* token lokal tetap dibersihkan */ }
      orderModalOpen = false;
      auth.authenticated = false;
      authError = '';
      networkInfo = null;
      courierMapOpen = false;
      lastCourierLive = null;
      updateBodyScrollLock();
      destroyMaps();
      render({ forceFull: true });
      onAuthChange?.({ loggedOut: true, role: 'admin' });
      return;
    }

    const panelBtn = event.target.closest('[data-toggle-panel]');
    if (panelBtn) {
      const target = panelBtn.dataset.togglePanel;
      openPanel = openPanel === target ? null : target;
      if (openPanel === 'lan' && !networkInfo) {
        await loadNetworkInfo();
      }
      if (openPanel !== 'store') storePickerOpen = false;
      render({ forceFull: true });
      return;
    }

    const copyBtn = event.target.closest('[data-copy-url]');
    if (copyBtn) {
      const urlText = copyBtn.dataset.copyUrl;
      try {
        await navigator.clipboard.writeText(urlText);
        showToast(`URL disalin: ${urlText}`, 'paid');
      } catch {
        showToast(`Salin manual: ${urlText}`);
      }
      return;
    }

    const filterBtn = event.target.closest('[data-filter]');
    if (filterBtn) {
      filter = filterBtn.dataset.filter;
      render({ forceFull: true });
      return;
    }

    // Modal dynamic items
    if (event.target.closest('#btn-add-item')) {
      captureFormDraft();
      if (formDraft.items.length >= 30) {
        showToast('Maksimal 30 item per pesanan.', 'error');
        return;
      }
      formDraft.items.push(createEmptyItem());
      const newIdx = formDraft.items.length - 1;
      render({ forceFull: true });
      setTimeout(() => container.querySelector(`#item-name-${newIdx}`)?.focus(), 20);
      return;
    }

    const removeItemBtn = event.target.closest('[data-item-remove]');
    if (removeItemBtn) {
      captureFormDraft();
      const idx = Number(removeItemBtn.dataset.itemRemove);
      if (formDraft.items.length <= 1) {
        formDraft.items = [createEmptyItem()];
      } else {
        formDraft.items.splice(idx, 1);
      }
      render({ forceFull: true });
      return;
    }

    if (event.target.closest('#btn-toggle-manual-total')) {
      captureFormDraft();
      if (!formDraft.manual_total_mode) {
        const autoSum = computeItemsTotals(formDraft.items).sum;
        formDraft.manual_total = autoSum > 0 ? String(autoSum) : formDraft.manual_total;
        formDraft.manual_total_mode = true;
      } else {
        formDraft.manual_total_mode = false;
      }
      render({ forceFull: true });
      if (formDraft.manual_total_mode) {
        setTimeout(() => container.querySelector('#order-amount')?.focus(), 20);
      }
      return;
    }

    const payChoiceBtn = event.target.closest('[data-pay-choice]');
    if (payChoiceBtn) {
      formDraft.payment_status = payChoiceBtn.dataset.payChoice;
      container.querySelectorAll('[data-pay-choice]').forEach((btn) => {
        const isActive = btn.dataset.payChoice === formDraft.payment_status;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', String(isActive));
      });
      syncLiveOrderFormMetrics();
      return;
    }

    if (event.target.closest('#btn-parse-order-maps')) {
      handleParseOrderMaps();
      return;
    }

    if (event.target.closest('#btn-parse-store-maps')) {
      handleParseStoreMaps();
      return;
    }

    if (event.target.closest('#btn-toggle-order-map')) {
      captureFormDraft();
      orderPickerOpen = !orderPickerOpen;
      render({ forceFull: true });
      return;
    }

    if (event.target.closest('#btn-clear-coords')) {
      captureFormDraft();
      resetOrderMapsParseState();
      formDraft.lat = '';
      formDraft.lng = '';
      formDraft.maps_input = '';
      render({ forceFull: true });
      return;
    }

    if (event.target.closest('#btn-toggle-store-map')) {
      storePickerOpen = !storePickerOpen;
      render({ forceFull: true });
      return;
    }

    if (event.target.closest('#btn-geocode-order')) {
      captureFormDraft();
      const q = formDraft.address.trim();
      if (q.length < 3) {
        showToast('Ketik alamat minimal 3 huruf terlebih dahulu.', 'error');
        return;
      }
      try {
        const res = await api.geocode(q);
        geocodeResults = res.results || [];
        if (geocodeResults.length === 0) {
          showToast('Alamat tidak ditemukan otomatis. Coba tempel link Google Maps atau geser pin.');
          orderPickerOpen = true;
        }
        render({ forceFull: true });
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const geoPick = event.target.closest('[data-geo-pick]');
    if (geoPick) {
      captureFormDraft();
      const item = geocodeResults[Number(geoPick.dataset.geoPick)];
      if (item) {
        formDraft.lat = item.lat.toFixed(6);
        formDraft.lng = item.lng.toFixed(6);
        geocodeResults = [];
        orderPickerOpen = true;
        showToast('Titik alamat diterapkan. Kamu bisa menggeser pin jika kurang pas.');
        render({ forceFull: true });
      }
      return;
    }

    if (event.target.closest('#btn-geocode-store')) {
      const addressInput = container.querySelector('#store-address');
      const q = addressInput?.value.trim() || '';
      if (q.length < 3) {
        showToast('Ketik alamat toko minimal 3 huruf.', 'error');
        return;
      }
      try {
        const res = await api.geocode(q);
        storeGeocodeResults = res.results || [];
        if (storeGeocodeResults.length === 0) {
          showToast('Alamat toko tidak ditemukan. Tempel link Google Maps atau geser pin manual.');
          storePickerOpen = true;
        }
        render({ forceFull: true });
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const storeGeoPick = event.target.closest('[data-store-geo-pick]');
    if (storeGeoPick) {
      const item = storeGeocodeResults[Number(storeGeoPick.dataset.storeGeoPick)];
      if (item) {
        storeGeocodeResults = [];
        storePickerOpen = true;
        render({ forceFull: true });
        const li = container.querySelector('#store-lat');
        const lgi = container.querySelector('#store-lng');
        if (li) li.value = item.lat.toFixed(6);
        if (lgi) lgi.value = item.lng.toFixed(6);
        mountStorePicker();
      }
      return;
    }

    const actionBtn = event.target.closest('[data-admin-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.adminAction;
    const orderId = Number(actionBtn.dataset.id);
    const allOrders = [...getState().active, ...getState().completed];
    const order = allOrders.find((item) => item.id === orderId);
    if (!order) return;

    if (action === 'toggle-payment') {
      const nextStatus = order.payment_status === 'LUNAS' ? 'BELUM_LUNAS' : 'LUNAS';
      try {
        await api.updateOrder(orderId, { payment_status: nextStatus });
        showToast(
          `${order.order_code} diubah menjadi ${nextStatus === 'LUNAS' ? 'LUNAS' : 'BELUM LUNAS'} — Kurir langsung terupdate.`,
          nextStatus === 'LUNAS' ? 'paid' : 'unpaid'
        );
        await refreshData();
      } catch (err) {
        if (err.status === 401) {
          lockSession('Sesi Admin berakhir. Silakan masuk kembali.');
          onAuthChange?.();
        } else {
          showToast(err.message, 'error');
        }
      }
      return;
    }

    if (action === 'undo-complete') {
      try {
        await api.updateOrder(orderId, { delivery_status: 'BELUM_DIANTAR' });
        showToast(`${order.order_code} dikembalikan ke Belum Diantar.`);
        await refreshData();
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    if (action === 'edit') {
      openEditOrderModal(order);
      return;
    }

    if (action === 'ask-delete') {
      confirmingDeleteId = orderId;
      render({ forceFull: true });
      return;
    }

    if (action === 'cancel-delete') {
      confirmingDeleteId = null;
      render({ forceFull: true });
      return;
    }

    if (action === 'confirm-delete') {
      try {
        await api.deleteOrder(orderId);
        confirmingDeleteId = null;
        if (editingId === orderId) {
          orderModalOpen = false;
          editingId = null;
          formDraft = createEmptyDraft();
          updateBodyScrollLock();
        }
        showToast(`Pesanan ${order.order_code} dihapus.`);
        await refreshData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  return {
    render,
    setCourierLive,
    isAuthenticated: () => Boolean(auth.loaded && auth.authenticated),
    lockSession,
    recheckAuth: async () => {
      await syncAuthStatus();
      render({ forceFull: true });
      onAuthChange?.();
    },
    onShow: async () => {
      render({ forceFull: true });
      if (!auth.loaded || Date.now() - lastAuthCheck > 30000) {
        await syncAuthStatus();
        onAuthChange?.();
      }
      render({ forceFull: true });
    },
    onHide: () => {
      updateBodyScrollLock();
      destroyMaps();
    },
  };
}
