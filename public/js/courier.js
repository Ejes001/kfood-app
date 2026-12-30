import { api, tokenStore } from './api.js';
import { loadLeaflet } from './map-loader.js';
import {
  buildMapsUrl,
  buildMultiStopMapsUrl,
  buildWhatsAppUrl,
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
}) {
  let subTab = 'active'; // 'active' | 'completed'
  let mapOpen = false;
  let confirmingId = null;
  let busyId = null;
  let leafletMap = null;
  let leafletLayerGroup = null;
  let mapError = '';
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
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '&copy; OpenStreetMap',
          maxZoom: 19,
        }).addTo(leafletMap);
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

  function renderOrderCard(order, { isCompleted = false, flashId = null } = {}) {
    const isPaid = order.payment_status === 'LUNAS';
    const mapsUrl = buildMapsUrl(order);
    const waUrl = buildWhatsAppUrl(order.customer_phone, order.customer_name, order.order_code);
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
          ${waUrl ? `<a class="btn btn-sm btn-outline" href="${escapeHtml(waUrl)}" target="_blank" rel="noopener noreferrer">Chat WA</a>` : ''}
          <button type="button" class="btn btn-primary btn-complete" data-action="ask-complete" data-id="${order.id}">
            Selesai Diantar
          </button>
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
      container.innerHTML = `<div class="empty-state"><p>Memeriksa sesi Kurir...</p></div>`;
      checkCourierAuth();
      return;
    }
    if (!courierAuth.authenticated) {
      renderAuthGate();
      return;
    }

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

    const sessionBarHtml = `
      <div class="courier-session-bar">
        <span class="field-hint" style="margin:0;">Sesi Kurir aktif · Pesanan tersinkron otomatis</span>
        <button type="button" class="btn btn-sm btn-outline" id="courier-logout-btn">Kunci / Keluar</button>
      </div>
    `;

    const activeHtml = `
      ${sessionBarHtml}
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
          ? list.map((order) => renderOrderCard(order, { isCompleted: subTab === 'completed', flashId })).join('')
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

  container.addEventListener('click', async (event) => {
    if (event.target.closest('#courier-logout-btn')) {
      busyId = null;
      confirmingId = null;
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
    if (isContainerVisible()) render();
  }

  return {
    render,
    isAuthenticated: () => Boolean(courierAuth.loaded && courierAuth.authenticated),
    lockSession,
    recheckAuth: async () => {
      await checkCourierAuth();
    },
    onShow: async () => {
      render();
      if (!courierAuth.loaded || !courierAuth.authenticated) {
        await checkCourierAuth();
      }
    },
    onHide: () => {
      destroyMap();
    },
  };
}
