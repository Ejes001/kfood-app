export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatRupiah(amount) {
  const num = Number(amount) || 0;
  return `Rp ${new Intl.NumberFormat('id-ID').format(num)}`;
}

export function formatKm(km) {
  if (km === null || km === undefined || !Number.isFinite(Number(km))) return '-';
  return `${Number(km).toFixed(2).replace('.', ',')} km`;
}

export function formatTimeLocal(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatLiveAge(ageMs) {
  const sec = Math.max(0, Math.round(Number(ageMs || 0) / 1000));
  if (sec < 5) return 'baru saja';
  if (sec < 60) return `${sec} dtk lalu`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} mnt lalu`;
  return `${Math.floor(min / 60)} jam lalu`;
}

export function hasCoords(order) {
  return (
    typeof order?.lat === 'number' &&
    typeof order?.lng === 'number' &&
    Number.isFinite(order.lat) &&
    Number.isFinite(order.lng)
  );
}

export function buildMapsUrl(order) {
  if (hasCoords(order)) {
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${order.lat},${order.lng}`)}`;
  }
  const address = String(order?.address || '').trim();
  if (!address) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
}

export function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  if (digits.startsWith('0')) return `62${digits.slice(1)}`;
  if (digits.startsWith('62')) return digits;
  return `62${digits}`;
}

export function buildTelephoneUrl(phone) {
  const normalized = normalizePhone(phone);
  return normalized ? `tel:+${normalized}` : null;
}

export const WA_TEMPLATES = [
  { id: 'on_the_way', label: 'Sedang menuju' },
  { id: 'arrived', label: 'Sudah tiba' },
  { id: 'cod', label: 'Konfirmasi COD' },
];

export function buildWhatsAppMessage(customerName, orderCode, template = 'on_the_way', order = null) {
  const name = String(customerName || 'Kak').trim() || 'Kak';
  const code = String(orderCode || '').trim();
  const suffix = code ? ` ${code}` : '';

  if (template === 'arrived') {
    return `Halo ${name}, kurir KAS Food sudah tiba di lokasi untuk pesanan${suffix}.`;
  }
  if (template === 'cod') {
    const payNote = order?.payment_status === 'LUNAS'
      ? 'Pembayaran sudah lunas.'
      : `Mohon siapkan pembayaran ${formatRupiah(order?.total_amount)} (COD).`;
    return `Halo ${name}, pesanan${suffix} dari KAS Food sudah sampai. ${payNote} Terima kasih.`;
  }
  return `Halo ${name}, pesanan${suffix} dari KAS Food sedang kami antar.`;
}

export function buildWhatsAppUrl(phone, customerName, orderCode, template = 'on_the_way', order = null) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  const text = buildWhatsAppMessage(customerName, orderCode, template, order);
  return `https://wa.me/${normalized}?text=${encodeURIComponent(text)}`;
}

/**
 * Arah dari posisi HP kurir ke stop berikutnya (origin sengaja dikosongkan
 * agar Google Maps memakai lokasi terkini kurir, bukan titik stop sebelumnya).
 */
export function buildNextStopMapsUrl(nextOrder) {
  if (!hasCoords(nextOrder)) return null;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${nextOrder.lat},${nextOrder.lng}`)}&travelmode=driving`;
}

/**
 * Tautan navigasi multi-stop Google Maps hingga 9 titik aktif pertama
 * (origin=toko, destination=stop terakhir, waypoints=stop antaranya).
 */
export function buildMultiStopMapsUrl(store, activeOrders) {
  if (!hasCoords(store)) return null;
  const stops = (Array.isArray(activeOrders) ? activeOrders : [])
    .filter((o) => hasCoords(o) && o.route_order !== null)
    .slice(0, 9);

  if (stops.length === 0) return null;

  const origin = `${store.lat},${store.lng}`;
  const last = stops[stops.length - 1];
  const destination = `${last.lat},${last.lng}`;
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('origin', origin);
  url.searchParams.set('destination', destination);
  url.searchParams.set('travelmode', 'driving');

  if (stops.length > 1) {
    const waypoints = stops
      .slice(0, -1)
      .map((s) => `${s.lat},${s.lng}`)
      .join('|');
    url.searchParams.set('waypoints', waypoints);
  }

  return url.toString();
}

export function formatItemsSummary(items) {
  if (!Array.isArray(items)) return '';
  return items
    .filter((item) => String(item?.name || '').trim())
    .map((item) => {
      const qty = Math.max(1, Number.parseInt(item.qty, 10) || 1);
      return `${qty}x ${String(item.name).trim()}`;
    })
    .join(', ')
    .slice(0, 300);
}

export function parseItemsJson(raw) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object' && String(item.name || '').trim())
      .map((item) => ({
        name: String(item.name).trim(),
        qty: Math.max(1, Number.parseInt(item.qty, 10) || 1),
        unit_price:
          item.unit_price === null || item.unit_price === undefined || item.unit_price === ''
            ? ''
            : String(item.unit_price),
      }));
  } catch {
    return [];
  }
}

