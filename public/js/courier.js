import { api, tokenStore } from './api.js';
import { deviceAssist } from './device-assist.js';
import { createCourierLiveTracker } from './courier-live.js';
import { loadLeaflet, addOsmTileLayer } from './map-loader.js';
import { pendingCompleteQueue } from './offline-queue.js';
import {
  buildMapsUrl,
  buildMultiStopMapsUrl,
  buildNextStopMapsUrl,
  buildTelephoneUrl,
  buildWhatsAppUrl,
  WA_TEMPLATES,
  escapeHtml,
  formatKm,
  formatRupiah,
  formatTimeLocal,
  hasCoords,
} from './utils.js';

export function createCourierView({
  container,
  getState,
  refreshData,
  showToast,
  notifier,
  onAuthChange,
  queue = pendingCompleteQueue,
  assist = deviceAssist,
  liveTracker = null,
}) {
  const tracker = liveTracker || createCourierLiveTracker({
    send: (payload) => api.updateCourierLocation(payload),
    clearRemote: () => api.clearCourierLocation().catch(() => {}),
    isActive: () =>
      courierAuth.authenticated &&
      isContainerVisible() &&
      subTab === 'active' &&
      (getState().active || []).length > 0,
    onStatusChange: () => {
      updateLiveButton();
    },
  });
  let subTab = 'active'; // 'active' | 'completed'
  let mapOpen = false;
  let confirmingId = null;
  let busyId = null;
  let leafletMap = null;
  let leafletLayerGroup = null;
  let mapError = '';
  let flushInFlight = false;
  let highlightedStopId = null;
  let openTemplatesFor = null;
  // Cache geometri rute di klien per urutan koordinat titik aktif
  let geometryCacheKey = '';
  let cachedRouteGeometry = null;
  let routeGeomRequestId = 0;

  let courierAuth = { loaded: false, authenticated: false, courier_pin_configured: true };
  let authError = '';
  let authBusy = false;
  let authCheckPromise = null;

  function isContainerVisible() {
    return !container.classList.contains('hidden');
  }

  function getRoutedActiveOrders() {
    return (getState().active || [])
      .filter((o) => hasCoords(o) && o.route_order !== null)
      .sort((a, b) => Number(a.route_order) - Number(b.route_order));
  }

  function findNextStop(order) {
    if (!order || order.route_order === null || !hasCoords(order)) return null;
    return getRoutedActiveOrders().find((o) => Number(o.route_order) > Number(order.route_order)) || null;
  }

  function shouldKeepScreenAwake() {
    return isContainerVisible() && subTab === 'active' && courierAuth.authenticated &&
      (getState().active || []).length > 0;
  }

  function liveToggleLabel() {
    const status = tracker.getStatus();
    if (status === 'denied') return 'Posisi Live: Izin Ditolak';
    if (!tracker.isEnabled()) return 'Posisi Live: Mati';
    if (status === 'error') return 'Posisi Live: Gagal Kirim';
    if (!(getState().active || []).length) return 'Posisi Live: Menunggu Pesanan';
    if (subTab !== 'active') return 'Posisi Live: Menunggu Antrean';
    if (status === 'active') return 'Posisi Live: Mengirim';
    if (status === 'waiting') return 'Posisi Live: Menunggu GPS';
    return 'Posisi Live: Siaga';
  }

  function updateLiveButton() {
    const btn = container.querySelector?.('#courier-live-toggle');
    if (!btn) return;
    const denied = tracker.getStatus() === 'denied';
    const pressed = tracker.isEnabled() && !denied;
    btn.textContent = liveToggleLabel();
    if ('disabled' in btn) btn.disabled = denied;
    btn.setAttribute?.('aria-pressed', String(pressed));
    btn.classList?.toggle?.('active', pressed);
  }

  function isRetryableDeliveryError(err) {
    const status = Number(err?.status);
    return status === 0 || status === 429 || status >= 500;
  }

  async function flushPendingCompletions() {
    if (flushInFlight || !courierAuth.authenticated) return 0;
    const items = queue.list();
    if (items.length === 0) return 0;

    flushInFlight = true;
    if (isContainerVisible()) render();
    let done = 0;
    try {
      for (const item of items) {
        if (!courierAuth.authenticated) break;
        try {
          const res = await api.completeOrder(item.id);
          queue.remove(item.id);
          done += 1;
          if (!res.already_completed && res.order) {
            notifier?.notifyOrderCompleted(res.order, { role: 'kurir' });
          }
        } catch (err) {
          if (err.status === 401) {
            lockSession('Sesi Kurir berakhir atau PIN diganti. Masuk kembali untuk mengirim ulang antrean.');
            onAuthChange?.();
            break;
          }
          if (isRetryableDeliveryError(err)) {
            queue.update(item.id, {
              attempts: Number(item.attempts || 0) + 1,
              lastError: err.message || 'Jaringan terputus',
            });
            break;
          }
          // Error permanen (mis. pesanan sudah dihapus Admin): lepas agar antrean tidak menggantung.
          queue.remove(item.id);
          showToast(`Antrean ${item.order_code || `#${item.id}`} dilepas: ${err.message}`, 'error');
        }
      }
      if (done > 0) {
        showToast(`${done} pesanan dari antrean berhasil dicatat di server.`, 'paid');
        await refreshData();
      }
    } finally {
      flushInFlight = false;
      if (isContainerVisible()) render();
    }
    return done;
  }

  function resetMapCache() {
    routeGeomRequestId += 1;
    geometryCacheKey = '';
    cachedRouteGeometry = null;
    mapError = '';
  }

  function buildStopsKey(store, activeOrders) {
    const stops = activeOrders
      .filter((o) => hasCoords(o) && o.route_order !== null)
      .map((o) => `${o.id}:${o.lat},${o.lng}`)
      .join(';');
    if (!stops) return '';
    return `${store?.lat ?? ''},${store?.lng ?? ''}|${stops}`;
  }

  function destroyMap() {
    if (leafletMap) {
      try {
        leafletMap.remove();
      } catch {
        // abaikan
      }
      leafletMap = null;
      leafletLayerGroup = null;
    }
  }

  async function resolveClientRouteGeometry(store, activeOrders) {
    const key = buildStopsKey(store, activeOrders);
    if (!key) {
      geometryCacheKey = '';
      cachedRouteGeometry = null;
      return null;
    }
    if (key === geometryCacheKey) {
      return cachedRouteGeometry;
    }

    const reqId = ++routeGeomRequestId;
    try {
      const res = await api.getRouteGeometry();
      if (reqId !== routeGeomRequestId) return null;
      geometryCacheKey = key;
      cachedRouteGeometry =
        res?.geometry?.type === 'LineString' && Array.isArray(res.geometry.coordinates)
          ? res.geometry
          : null;
      return cachedRouteGeometry;
    } catch {
      if (reqId !== routeGeomRequestId) return null;
      geometryCacheKey = '';
      cachedRouteGeometry = null;
      return null;
    }
  }

  async function renderOrUpdateMap(store, activeOrders) {
    if (!mapOpen || !courierAuth.authenticated) return;
    const canvas = container.querySelector('#courier-map-canvas');
    if (!canvas) return;

    try {
      const L = await loadLeaflet();
      mapError = '';
      if (!mapOpen || !courierAuth.authenticated || !container.querySelector('#courier-map-canvas')) return;

      if (!leafletMap) {
        leafletMap = L.map(canvas, { zoomControl: true }).setView([store.lat, store.lng], 13);
        addOsmTileLayer(L, leafletMap);
        leafletLayerGroup = L.layerGroup().addTo(leafletMap);
      } else {
        leafletLayerGroup.clearLayers();
      }

      const pinPoints = [[store.lat, store.lng]];
      const storeIcon = L.divIcon({
        className: '',
        html: `<div class="leaflet-store-pin">${escapeHtml(store.store_name || 'Toko')}</div>`,
        iconSize: [null, null],
        iconAnchor: [32, 14],
      });
      L.marker([store.lat, store.lng], { icon: storeIcon })
        .bindPopup(`<strong>${escapeHtml(store.store_name)}</strong><br>${escapeHtml(store.store_address)}`)
        .addTo(leafletLayerGroup);

      for (const order of activeOrders) {
        if (!hasCoords(order) || order.route_order === null) continue;
        pinPoints.push([order.lat, order.lng]);
        const icon = L.divIcon({
          className: '',
          html: `<div class="leaflet-stop-pin">${escapeHtml(order.route_order)}</div>`,
          iconSize: [28, 28],
          iconAnchor: [14, 14],
        });
        const payLabel = order.payment_status === 'LUNAS'
          ? 'LUNAS'
          : `BELUM LUNAS · ${formatRupiah(order.total_amount)}`;
        L.marker([order.lat, order.lng], { icon })
          .bindPopup(
            `<strong>#${escapeHtml(order.route_order)} ${escapeHtml(order.customer_name)}</strong><br>` +
            `${escapeHtml(order.address)}<br>` +
            `<span>${escapeHtml(payLabel)}</span>`
          )
          .addTo(leafletLayerGroup);
      }

      if (pinPoints.length > 1) {
        const currentKey = buildStopsKey(store, activeOrders);
        let routeLayer = null;

        if (currentKey === geometryCacheKey && cachedRouteGeometry) {
          const latLngs = cachedRouteGeometry.coordinates.map(([lng, lat]) => [lat, lng]);
          routeLayer = L.polyline(latLngs, {
            color: '#0F766E',
            weight: 5,
            opacity: 0.9,
          }).addTo(leafletLayerGroup);
          leafletMap.fitBounds(routeLayer.getBounds(), { padding: [32, 32], maxZoom: 15 });
        } else {
          routeLayer = L.polyline(pinPoints, {
            color: '#0F766E',
            weight: 4,
            opacity: 0.72,
            dashArray: '8 8',
          }).addTo(leafletLayerGroup);
          leafletMap.fitBounds(pinPoints, { padding: [32, 32], maxZoom: 15 });

          const geom = await resolveClientRouteGeometry(store, activeOrders);
          if (geom && mapOpen && courierAuth.authenticated && leafletMap && leafletLayerGroup && buildStopsKey(store, getState().active) === currentKey) {
            leafletLayerGroup.removeLayer(routeLayer);
            const latLngs = geom.coordinates.map(([lng, lat]) => [lat, lng]);
            const roadLine = L.polyline(latLngs, {
              color: '#0F766E',
              weight: 5,
              opacity: 0.9,
            }).addTo(leafletLayerGroup);
            leafletMap.fitBounds(roadLine.getBounds(), { padding: [32, 32], maxZoom: 15 });
          }
        }
      } else {
        leafletMap.setView([store.lat, store.lng], 14);
      }

      setTimeout(() => leafletMap?.invalidateSize(), 60);
    } catch (err) {
      mapError = err.message || 'Peta tidak dapat dimuat.';
      const shell = container.querySelector('#courier-map-shell');
      if (shell) {
        shell.innerHTML = `<div class="map-fallback">${escapeHtml(mapError)} Gunakan tombol <strong>Buka Maps</strong> pada tiap pesanan.</div>`;
      }
    }
  }

  function renderAuthGate() {
    destroyMap();
    const pinMissing = courierAuth.loaded && courierAuth.courier_pin_configured === false;
    const existingPin = container.querySelector('#courier-auth-pin')?.value || '';
    const hadFocus = document.activeElement?.id === 'courier-auth-pin';
    container.innerHTML = `
      <div class="auth-wrapper">
        <div class="card auth-card">
          <div class="auth-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="18.5" cy="17.5" r="3.5"/>
              <circle cx="5.5" cy="17.5" r="3.5"/>
              <path d="M12 17.5V14l-3-3 4-3 2 3h2"/>
            </svg>
          </div>
          <h2>Masuk Menu Kurir</h2>
          <p>Data nama, alamat, dan nomor HP pelanggan dilindungi. Masukkan <strong>PIN Kurir</strong> untuk melihat daftar pengantaran.</p>

          ${pinMissing
            ? `<div class="alert-box alert-error" style="margin-bottom:14px;">PIN Kurir belum diatur di server. Admin Toko dapat mengaturnya di menu Admin → Pengaturan → Ganti PIN Kurir, atau hubungi pemilik toko.</div>`
            : ''}
          ${authError ? `<div class="alert-box alert-error" style="margin-bottom:14px;">${escapeHtml(authError)}</div>` : ''}

          <form id="courier-login-form" class="form-stack" autocomplete="off">
            <div class="field">
              <label for="courier-auth-pin">PIN Kurir</label>
              <input id="courier-auth-pin" class="input pin-input" type="password" inputmode="numeric" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required placeholder="••••••" autocomplete="current-password">
            </div>
            <button type="submit" class="btn btn-primary btn-block" ${authBusy ? 'disabled' : ''}>
              ${authBusy ? 'Memeriksa PIN...' : 'Masuk ke Menu Kurir'}
            </button>
          </form>
          <p class="field-hint" style="margin-top:14px;">Kurir hanya dapat melihat rute &amp; menandai pesanan selesai diantar. Perubahan pembayaran/harga hanya bisa dilakukan Admin Toko.</p>
        </div>
      </div>
    `;
    const pinInput = container.querySelector('#courier-auth-pin');
    if (pinInput && existingPin) pinInput.value = existingPin;
    if (pinInput && hadFocus) pinInput.focus({ preventScroll: true });
  }

  function renderOrderCard(order, { isCompleted = false, flashId = null, isPending = false } = {}) {
    const isPaid = order.payment_status === 'LUNAS';
    const mapsUrl = buildMapsUrl(order);
    const telUrl = !isCompleted ? buildTelephoneUrl(order.customer_phone) : null;
    const waLinks = !isCompleted
      ? WA_TEMPLATES.map((t) => ({
          ...t,
          url: buildWhatsAppUrl(order.customer_phone, order.customer_name, order.order_code, t.id, order),
        })).filter((t) => t.url)
      : [];
    const nextStop = !isCompleted ? findNextStop(order) : null;
    const nextUrl = nextStop ? buildNextStopMapsUrl(nextStop) : null;
    const isConfirming = confirmingId === order.id;
    const isBusy = busyId === order.id;
    const flashClass = flashId === order.id ? 'live-flash' : '';

    let stopBadgeHtml = '';
    if (isCompleted) {
      stopBadgeHtml = `<div class="stop-number done" title="Selesai diantar">✓</div>`;
    } else if (order.route_order !== null) {
      stopBadgeHtml = `<div class="stop-number">#${escapeHtml(order.route_order)}</div>`;
    } else {
      stopBadgeHtml = `<div class="stop-number no-coord" title="Titik peta belum diatur">?</div>`;
    }

    let distanceHtml = '';
    if (isCompleted) {
      const timeText = formatTimeLocal(order.delivered_at);
      distanceHtml = `
        <div class="distance-pill">
          <div class="distance-main" style="color: var(--paid-ink);">Selesai</div>
          <div class="distance-sub">${timeText ? `Pukul ${escapeHtml(timeText)}` : 'Diantar'}</div>
        </div>
      `;
    } else if (order.route_order !== null) {
      const fromText = order.from_label === 'Toko' ? 'dari toko' : `dari ${order.from_label}`;
      distanceHtml = `
        <div class="distance-pill">
          <div class="distance-main">+${escapeHtml(formatKm(order.leg_km))}</div>
          <div class="distance-sub">${escapeHtml(fromText)} · Total ${escapeHtml(formatKm(order.cumulative_km))}</div>
        </div>
      `;
    } else {
      distanceHtml = `
        <div class="distance-pill">
          <div class="distance-sub">Titik peta<br>belum diatur</div>
        </div>
      `;
    }

    let actionArea = '';
    if (!isCompleted) {
      if (isConfirming) {
        actionArea = `
          <div class="confirm-inline">
            <span>Konfirmasi pesanan ini selesai diantar?</span>
            <div class="confirm-inline-actions">
              <button type="button" class="btn btn-sm btn-outline" data-action="cancel-complete" data-id="${order.id}" ${isBusy ? 'disabled' : ''}>Batal</button>
              <button type="button" class="btn btn-sm btn-primary" data-action="confirm-complete" data-id="${order.id}" ${isBusy ? 'disabled' : ''}>
                ${isBusy ? 'Menyimpan...' : 'Ya, Selesai'}
              </button>
            </div>
          </div>
        `;
      } else {
        actionArea = `
          ${mapsUrl ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer">Buka Maps</a>` : ''}
          ${nextUrl
            ? `<a class="btn btn-sm btn-outline next-stop-link" href="${escapeHtml(nextUrl)}" target="_blank" rel="noopener noreferrer"
                 data-action="next-stop" data-next-id="${nextStop.id}"
                 title="Arah dari posisi HP ke stop #${escapeHtml(nextStop.route_order)}">Lanjut ke #${escapeHtml(nextStop.route_order)}</a>`
            : ''}
          ${waLinks[0] ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(waLinks[0].url)}" target="_blank" rel="noopener noreferrer">Chat WA</a>` : ''}
          ${telUrl ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(telUrl)}">Telepon</a>` : ''}
          ${isPending ? `<span class="pending-card-badge" title="Menunggu sinyal untuk terkirim ke server">Menunggu sinkron</span>` : ''}
          <button type="button" class="btn btn-primary btn-complete" data-action="ask-complete" data-id="${order.id}">
            Selesai Diantar
          </button>
          ${waLinks.length > 0
            ? `<details class="contact-templates" data-id="${order.id}" ${openTemplatesFor === order.id ? 'open' : ''}>
                <summary>Template WA Cepat</summary>
                <div class="contact-template-list">
                  ${waLinks.map((t) => `<a class="btn btn-sm btn-outline" href="${escapeHtml(t.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t.label)}</a>`).join('')}
                </div>
              </details>`
            : ''}
        `;
      }
    } else {
      actionArea = `
        ${mapsUrl ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer">Lihat Maps</a>` : ''}
        <span class="badge badge-paid" style="margin-left:auto;">Sudah diterima</span>
      `;
    }

    return `
      <article class="delivery-card ${isCompleted ? 'is-completed' : ''} ${flashClass}" data-order-id="${order.id}">
        <div class="delivery-card-head">
          <div class="stop-identity">
            ${stopBadgeHtml}
            <div class="stop-meta">
              <h3 class="customer-name">${escapeHtml(order.customer_name)}</h3>
              <div class="order-code">
                ${escapeHtml(order.order_code)}
                ${!isCompleted && order.eta_min ? ` · Est. ~${escapeHtml(order.eta_min)} mnt` : ''}
              </div>
            </div>
          </div>
          ${distanceHtml}
        </div>

        <div class="delivery-body">
          <p class="delivery-address">${escapeHtml(order.address)}</p>
          ${order.items_summary ? `<p class="delivery-items">${escapeHtml(order.items_summary)}</p>` : ''}
          ${order.notes ? `<p class="delivery-notes">Catatan: ${escapeHtml(order.notes)}</p>` : ''}

          <div class="payment-banner ${isPaid ? 'paid' : 'unpaid'}">
            <div>
              <div class="payment-banner-status">${isPaid ? 'LUNAS' : 'BELUM LUNAS'}</div>
              <div class="payment-banner-detail">${isPaid ? 'Tidak perlu tagih uang' : 'Tagih pembayaran (COD)'}</div>
            </div>
            <div class="payment-banner-amount">${escapeHtml(formatRupiah(order.total_amount))}</div>
          </div>
        </div>

        <div class="delivery-actions">
          ${actionArea}
        </div>
      </article>
    `;
  }

  function render({ flashId = null } = {}) {
    if (!courierAuth.loaded) {
      assist.syncWakeLock(false);
      tracker.stop();
      container.innerHTML = `<div class="empty-state"><p>Memeriksa sesi Kurir...</p></div>`;
      checkCourierAuth();
      return;
    }
    if (!courierAuth.authenticated) {
      assist.syncWakeLock(false);
      tracker.stop();
      renderAuthGate();
      return;
    }

    const activeFlashId = flashId || highlightedStopId;
    highlightedStopId = null;
    const state = getState();
    const {
      store,
      active,
      completed,
      summary,
      total_route_km: totalRouteKm,
      total_route_min: totalRouteMin,
      distance_source: distanceSource,
    } = state;
    const list = subTab === 'active' ? active : completed;
    const hasRoutedStops = active.some((o) => hasCoords(o) && o.route_order !== null);
    const multiStopUrl = hasRoutedStops ? buildMultiStopMapsUrl(store, active) : null;
    const isRoad = distanceSource === 'road';

    if (!mapOpen) {
      destroyMap();
    }

    const pendingItems = subTab === 'active' ? queue.list() : [];
    const pendingIds = new Set(pendingItems.map((item) => Number(item.id)));
    const pendingBannerHtml = pendingItems.length > 0
      ? `<div class="pending-queue-banner ${flushInFlight ? 'is-syncing' : ''}" id="pending-queue-banner" role="status">
          <span>${pendingItems.length} pesanan menunggu terkirim${flushInFlight ? ' · sedang mengirim ulang...' : ' · otomatis saat sinyal kembali'}</span>
          <div class="pending-queue-actions">
            <button type="button" class="btn btn-sm btn-outline" data-action="retry-pending" ${flushInFlight ? 'disabled' : ''}>
              ${flushInFlight ? 'Mengirim...' : 'Coba Kirim Ulang'}
            </button>
          </div>
        </div>`
      : '';

    const wakeLockEnabled = assist.isEnabled();
    tracker.sync();
    const liveEnabled = tracker.isEnabled();
    const liveDenied = tracker.getStatus() === 'denied';
    const sessionBarHtml = `
      <div class="courier-session-bar">
        <span class="field-hint" style="margin:0;">Sesi Kurir aktif · Posisi live hanya terlihat Admin Toko</span>
        <div class="courier-session-actions">
          ${tracker.isSupported()
            ? `<button type="button" class="btn btn-sm btn-outline wake-lock-btn ${liveEnabled && !liveDenied ? 'active' : ''}"
                 id="courier-live-toggle" data-action="toggle-live"
                 aria-pressed="${liveEnabled && !liveDenied}"
                 ${liveDenied ? 'disabled' : ''}
                 title="Bagikan posisi Kurir secara live ke peta Admin saat tab Kurir terbuka dan ada pesanan aktif">
                 ${escapeHtml(liveToggleLabel())}
               </button>`
            : ''}
          ${assist.isSupported()
            ? `<button type="button" class="btn btn-sm btn-outline wake-lock-btn ${wakeLockEnabled ? 'active' : ''}"
                 data-action="toggle-wake-lock" aria-pressed="${wakeLockEnabled}"
                 title="Menjaga layar tetap menyala saat ada antrean pengantaran">
                 Layar Menyala: ${wakeLockEnabled ? 'Aktif' : 'Mati'}
               </button>`
            : ''}
          <button type="button" class="btn btn-sm btn-outline" id="courier-logout-btn">Kunci / Keluar</button>
        </div>
      </div>
    `;

    assist.syncWakeLock(shouldKeepScreenAwake());

    const activeHtml = `
      ${sessionBarHtml}
      ${pendingBannerHtml}
      <div class="stats-grid cols-3">
        <div class="stat-tile">
          <div class="stat-label">Sisa Antar</div>
          <div class="stat-value accent-brand">${escapeHtml(summary.active_count)}</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">Tagihan COD</div>
          <div class="stat-value accent-amber">${escapeHtml(formatRupiah(summary.active_cod_amount))}</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">Total Rute</div>
          <div class="stat-value">${escapeHtml(formatKm(totalRouteKm))}</div>
          ${totalRouteMin > 0 ? `<div class="stat-sub">Est. ~${escapeHtml(totalRouteMin)} mnt</div>` : ''}
        </div>
      </div>

      <div class="toolbar">
        <div class="segmented" role="tablist" aria-label="Status pengantaran">
          <button type="button" class="seg-btn ${subTab === 'active' ? 'active' : ''}" data-subtab="active" role="tab" aria-selected="${subTab === 'active'}">
            Belum Diantar (${escapeHtml(active.length)})
          </button>
          <button type="button" class="seg-btn ${subTab === 'completed' ? 'active' : ''}" data-subtab="completed" role="tab" aria-selected="${subTab === 'completed'}">
            Selesai (${escapeHtml(completed.length)})
          </button>
        </div>

        ${subTab === 'active' && hasRoutedStops
          ? `<div class="toolbar-actions">
              ${multiStopUrl
                ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(multiStopUrl)}" target="_blank" rel="noopener noreferrer" id="courier-gmaps-multi">
                    Buka Rute di Google Maps
                  </a>`
                : ''}
              <button type="button" class="btn btn-sm ${mapOpen ? 'btn-primary' : 'btn-outline'}" id="courier-toggle-map">
                ${mapOpen ? 'Tutup Peta' : 'Lihat Peta Rute'}
              </button>
            </div>`
          : ''}
      </div>

      ${mapOpen && subTab === 'active'
        ? `<div class="map-shell" id="courier-map-shell">
            ${mapError
              ? `<div class="map-fallback">${escapeHtml(mapError)} Gunakan tombol <strong>Buka Maps</strong> pada tiap pesanan.</div>`
              : `<div id="courier-map-canvas" class="map-canvas"></div>`}
          </div>`
        : ''}

      ${subTab === 'active' && active.length > 0
        ? `<div class="route-meta-row">
            ${hasRoutedStops
              ? `<span class="route-source-badge ${isRoad ? 'road' : 'straight'}" id="route-source-badge">
                  ${isRoad ? 'Rute Jalan Peta' : 'Estimasi Garis Lurus'}
                </span>`
              : ''}
            <p class="route-note">
              Diurutkan otomatis dengan <strong>Rute Optimasi Berantai</strong> dari <strong>${escapeHtml(store?.store_name || 'KAS Food')}</strong>${totalRouteMin > 0 ? ` · Est. total ~${escapeHtml(totalRouteMin)} mnt` : ''}.
            </p>
          </div>`
        : ''}

      <div class="courier-list">
        ${list.length > 0
          ? list.map((order) => renderOrderCard(order, {
              isCompleted: subTab === 'completed',
              flashId: activeFlashId,
              isPending: pendingIds.has(order.id),
            })).join('')
          : `<div class="empty-state">
              <h3>${subTab === 'active' ? 'Semua pesanan sudah diantar' : 'Belum ada pengantaran selesai'}</h3>
              <p>${subTab === 'active'
                ? 'Menunggu pesanan baru dari Admin Toko KAS Food. Layar akan tersambung otomatis.'
                : 'Pesanan yang ditandai Selesai Diantar akan muncul di sini.'}</p>
            </div>`}
      </div>
    `;

    // Simpan instance peta jika masih terbuka saat re-render
    if (mapOpen && leafletMap && subTab === 'active') {
      const existingShell = container.querySelector('#courier-map-shell');
      const hadCanvas = existingShell?.querySelector('#courier-map-canvas');
      if (hadCanvas) {
        container.innerHTML = activeHtml;
        const newShell = container.querySelector('#courier-map-shell');
        if (newShell && !mapError) {
          newShell.replaceWith(existingShell);
          renderOrUpdateMap(store, active);
        }
        return;
      }
    }

    container.innerHTML = activeHtml;
    if (mapOpen && subTab === 'active' && !mapError) {
      renderOrUpdateMap(store, active);
    }
  }

  async function checkCourierAuth() {
    if (authCheckPromise) return authCheckPromise;
    authCheckPromise = (async () => {
      try {
        const status = await api.getAuthStatus('courier');
        courierAuth = {
          loaded: true,
          authenticated: Boolean(status.authenticated),
          courier_pin_configured: status.courier_pin_configured !== false,
        };
        authError = '';
        if (!courierAuth.authenticated && tokenStore.hasCourierToken()) {
          tokenStore.clearRole('courier');
        }
      } catch (err) {
        courierAuth.loaded = true;
        // Jangan buka data bila status tidak bisa diverifikasi
        courierAuth.authenticated = false;
        authError = err.status === 0 ? '' : err.message;
      } finally {
        authCheckPromise = null;
        render();
      }
      onAuthChange?.();
    })();
    return authCheckPromise;
  }

  container.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.id !== 'courier-login-form') return;
    event.preventDefault();

    const pin = String(container.querySelector('#courier-auth-pin')?.value || '').trim();
    if (!/^\d{6,8}$/.test(pin)) {
      authError = 'PIN Kurir harus 6–8 digit angka.';
      render();
      return;
    }

    authBusy = true;
    authError = '';
    render();
    try {
      await api.login(pin, 'courier');
      courierAuth = { loaded: true, authenticated: true, courier_pin_configured: true };
      subTab = 'active';
      showToast('Berhasil masuk sebagai Kurir.', 'paid');
      onAuthChange?.({ role: 'courier' });
    } catch (err) {
      authError = err.message;
      courierAuth.authenticated = false;
    } finally {
      authBusy = false;
      render();
    }
  });

  // `toggle` tidak bubble; capture dipakai agar status buka/tutup template WA
  // tidak hilang saat ada sinkronisasi yang memicu re-render.
  container.addEventListener('toggle', (event) => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('contact-templates')) return;
    const id = Number(details.dataset.id);
    if (details.open) {
      openTemplatesFor = id;
    } else if (openTemplatesFor === id) {
      openTemplatesFor = null;
    }
  }, true);

  container.addEventListener('click', async (event) => {
    if (event.target.closest('#courier-logout-btn')) {
      busyId = null;
      confirmingId = null;
      assist.syncWakeLock(false);
      try {
        await api.logout('courier');
      } catch {
        // token lokal tetap dihapus oleh api.logout
      }
      courierAuth.authenticated = false;
      authError = '';
      mapOpen = false;
      destroyMap();
      resetMapCache();
      tracker.stop();
      tracker.resetSentState();
      api.clearCourierLocation().catch(() => {});
      render();
      showToast('Menu Kurir dikunci. Data pelanggan disembunyikan.');
      onAuthChange?.({ loggedOut: true, role: 'courier' });
      return;
    }

    if (!courierAuth.authenticated) return;

    const subTabBtn = event.target.closest('[data-subtab]');
    if (subTabBtn) {
      subTab = subTabBtn.dataset.subtab;
      confirmingId = null;
      if (subTab !== 'active') {
        mapOpen = false;
        destroyMap();
      }
      render();
      return;
    }

    if (event.target.closest('#courier-toggle-map')) {
      mapOpen = !mapOpen;
      if (!mapOpen) destroyMap();
      render();
      return;
    }

    const actionBtn = event.target.closest('[data-action]');
    if (!actionBtn) return;

    const action = actionBtn.dataset.action;

    if (action === 'toggle-live') {
      const next = tracker.setEnabled(!tracker.isEnabled());
      render();
      showToast(next
        ? 'Posisi live aktif; hanya terlihat di peta Admin saat tab Kurir terbuka.'
        : 'Posisi live dimatikan dan titik terakhir dihapus dari peta Admin.');
      return;
    }

    if (action === 'toggle-wake-lock') {
      const next = !assist.isEnabled();
      assist.setWakeLockEnabled(next);
      assist.syncWakeLock(shouldKeepScreenAwake());
      render();
      showToast(next ? 'Layar tetap menyala saat tab Kurir aktif.' : 'Layar tetap menyala dimatikan.');
      return;
    }

    if (action === 'retry-pending') {
      void flushPendingCompletions();
      return;
    }

    if (action === 'next-stop') {
      const nextId = Number(actionBtn.dataset.nextId);
      const nextOrder = (getState().active || []).find((o) => o.id === nextId);
      if (nextOrder) {
        highlightedStopId = nextId;
        assist.vibrate([40]);
        render();
        requestAnimationFrame(() => {
          container.querySelector(`[data-order-id="${nextId}"]`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        });
      }
      // Tidak memanggil preventDefault: tautan Google Maps tetap dibuka di tab baru.
      return;
    }

    const orderId = Number(actionBtn.dataset.id);
    if (!orderId) return;

    if (action === 'ask-complete') {
      confirmingId = orderId;
      render();
      return;
    }

    if (action === 'cancel-complete') {
      confirmingId = null;
      render();
      return;
    }

    if (action === 'confirm-complete') {
      busyId = orderId;
      render();
      try {
        const res = await api.completeOrder(orderId);
        queue.remove(orderId);
        confirmingId = null;
        if (!res.already_completed && res.order) {
          notifier?.notifyOrderCompleted(res.order, { role: 'kurir' });
        }
        showToast(
          res.already_completed
            ? `Pesanan ${res.order.order_code} sudah tercatat selesai.`
            : `Pesanan ${res.order.order_code} selesai diantar. Status di Admin diperbarui.`,
          'paid'
        );
        await refreshData();
      } catch (err) {
        if (err.status === 401) {
          lockSession('Sesi Kurir berakhir atau PIN diganti. Silakan masuk kembali.');
          onAuthChange?.();
          return;
        }
        if (isRetryableDeliveryError(err)) {
          confirmingId = null;
          const code = (getState().active || []).find((o) => o.id === orderId)?.order_code || '';
          queue.add({ id: orderId, order_code: code });
          queue.update(orderId, { attempts: 1, lastError: err.message || 'Jaringan terputus' });
          showToast(
            `Sinyal terputus. ${code ? `${code} ` : ''}disimpan di antrean dan akan dikirim ulang otomatis.`,
            'error'
          );
          return;
        }
        showToast(err.message, 'error');
      } finally {
        busyId = null;
        if (courierAuth.authenticated) render();
      }
    }
  });

  function lockSession(message) {
    courierAuth.loaded = true;
    courierAuth.authenticated = false;
    authBusy = false;
    authError = message || '';
    confirmingId = null;
    busyId = null;
    mapOpen = false;
    destroyMap();
    resetMapCache();
    assist.syncWakeLock(false);
    tracker.stop();
    if (isContainerVisible()) render();
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      if (courierAuth.authenticated) void flushPendingCompletions();
    });
  }

  return {
    render,
    isAuthenticated: () => Boolean(courierAuth.loaded && courierAuth.authenticated),
    lockSession,
    flushPending: () => flushPendingCompletions(),
    recheckAuth: async () => {
      await checkCourierAuth();
    },
    onShow: async () => {
      render();
      if (!courierAuth.loaded || !courierAuth.authenticated) {
        await checkCourierAuth();
      } else {
        void flushPendingCompletions();
      }
    },
    onHide: () => {
      destroyMap();
      assist.syncWakeLock(false);
      tracker.stop();
    },
  };
}
