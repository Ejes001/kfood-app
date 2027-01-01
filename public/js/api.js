import { API_BASE_URL } from './config.js';

const TOKEN_STORAGE_KEYS = {
  admin: 'kas_food_token_admin',
  courier: 'kas_food_token_courier',
};
const CLIENT_ID_STORAGE_KEY = 'kas_food_client_id';

function readStorage(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(storage, key, value) {
  try {
    storage.setItem(key, value);
  } catch {
    // Penyimpanan bisa diblokir browser (mode privat ketat); sesi tetap berjalan selama halaman terbuka
    // melalui fallback memori di bawah.
  }
}

function removeStorage(storage, key) {
  try {
    storage.removeItem(key);
  } catch {
    // abaikan
  }
}

const memoryTokenFallback = { admin: null, courier: null };

function parseTokenRecord(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.token !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(parsed.token) ||
      !Number.isFinite(Number(parsed.expiresAt))
    ) {
      return null;
    }
    return { token: parsed.token.toLowerCase(), expiresAt: Number(parsed.expiresAt) };
  } catch {
    return null;
  }
}

function getOwnTokenRecord(role) {
  if (role !== 'admin' && role !== 'courier') return null;
  const key = TOKEN_STORAGE_KEYS[role];
  let record = parseTokenRecord(readStorage(localStorage, key));
  if (!record && memoryTokenFallback[role]) {
    record = memoryTokenFallback[role];
  }
  if (!record) return null;
  if (record.expiresAt <= Date.now()) {
    removeStorage(localStorage, key);
    memoryTokenFallback[role] = null;
    return null;
  }
  return record;
}

function saveOwnTokenRecord(role, token, expiresAtIso) {
  if (role !== 'admin' && role !== 'courier') return;
  const parsedExpiry = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
  const fallbackTtl = role === 'courier' ? 7 * 24 * 3600 * 1000 : 12 * 3600 * 1000;
  const record = {
    token: String(token).toLowerCase(),
    expiresAt: Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + fallbackTtl,
  };
  const raw = JSON.stringify(record);
  writeStorage(localStorage, TOKEN_STORAGE_KEYS[role], raw);
  memoryTokenFallback[role] = record;
}

function clearOwnTokenRecord(role) {
  if (role !== 'admin' && role !== 'courier') return;
  removeStorage(localStorage, TOKEN_STORAGE_KEYS[role]);
  memoryTokenFallback[role] = null;
}

function clearTokenValueEverywhere(tokenValue) {
  if (!tokenValue) return;
  for (const role of ['admin', 'courier']) {
    const rec = getOwnTokenRecord(role);
    if (rec && rec.token === tokenValue.toLowerCase()) {
      clearOwnTokenRecord(role);
    }
  }
}

export const tokenStore = {
  getOwnToken: (role) => getOwnTokenRecord(role)?.token || '',
  getForRole(role) {
    if (role === 'admin') return getOwnTokenRecord('admin')?.token || '';
    // Kurir memakai token Kurir sendiri, atau fallback token Admin (Admin sudah terautentikasi penuh).
    return getOwnTokenRecord('courier')?.token || getOwnTokenRecord('admin')?.token || '';
  },
  hasAnyValidToken: () => Boolean(getOwnTokenRecord('admin') || getOwnTokenRecord('courier')),
  hasAdminToken: () => Boolean(getOwnTokenRecord('admin')),
  hasCourierToken: () => Boolean(getOwnTokenRecord('courier')),
  clearRole: clearOwnTokenRecord,
  clearTokenValue: clearTokenValueEverywhere,
  getClientId() {
    let id = readStorage(sessionStorage, CLIENT_ID_STORAGE_KEY);
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      const bytes = crypto.getRandomValues(new Uint8Array(12));
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      writeStorage(sessionStorage, CLIENT_ID_STORAGE_KEY, id);
    }
    return id;
  },
};

function getApiBase() {
  const override = typeof window !== 'undefined' ? window.__KAS_API_BASE_URL__ : '';
  return String(override || API_BASE_URL || '').trim().replace(/\/+$/, '');
}

async function request(path, options = {}) {
  const {
    role = 'admin',
    auth = true,
    tokenOverride,
    headers: customHeaders = {},
    ...rest
  } = options;

  const headers = {
    ...(rest.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    'X-Client-Id': tokenStore.getClientId(),
    ...customHeaders,
  };

  let sentToken = '';
  if (tokenOverride !== undefined) {
    sentToken = tokenOverride || '';
  } else if (auth) {
    sentToken = tokenStore.getForRole(role);
  }
  if (sentToken) {
    headers.Authorization = `Bearer ${sentToken}`;
  }

  const config = {
    method: rest.method || 'GET',
    credentials: 'omit', // Tidak memakai cookie; murni Bearer token di header Authorization
    cache: 'no-store',
    ...rest,
    // Referer hanya dikirim ke tile OSM (via referrerPolicy khusus layer peta), bukan ke API.
    referrerPolicy: 'no-referrer',
    headers,
  };

  if (rest.body !== undefined && typeof rest.body !== 'string') {
    config.body = JSON.stringify(rest.body);
  }

  const base = getApiBase();
  const url = path.startsWith('http') ? path : `${base}${path}`;

  let response;
  try {
    response = await fetch(url, config);
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError';
    const wrapped = new Error(
      isTimeout
        ? 'Waktu tunggu habis saat menghubungi server. Periksa koneksi internet lalu coba lagi.'
        : 'Tidak dapat terhubung ke server. Periksa koneksi internet atau jaringan Anda.'
    );
    wrapped.status = 0;
    throw wrapped;
  }

  let data = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    data = await response.json().catch(() => null);
  }

  if (!response.ok) {
    if (response.status === 401 && sentToken) {
      // Server menolak token ini (kedaluwarsa/dicabut): hapus hanya token yang persis sama.
      clearTokenValueEverywhere(sentToken);
    }
    const err = new Error(data?.error || `Permintaan gagal (HTTP ${response.status}).`);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

export const api = {
  health: () => request('/api/health', { auth: false }),
  getClientId: () => tokenStore.getClientId(),
  getOrders: () => request('/api/orders', { role: 'courier' }),
  sync: ({ version, lastEventId, forceRefresh = false, role = 'courier' } = {}) => {
    const headers = {};
    if (version !== undefined && version !== null) headers['X-State-Version'] = String(version);
    if (lastEventId !== undefined && lastEventId !== null) {
      headers['X-Last-Event-Id'] = String(lastEventId);
    }
    if (forceRefresh) headers['X-Force-Refresh'] = '1';
    return request('/api/sync', { role: role === 'admin' ? 'admin' : 'courier', headers });
  },
  getAuthStatus: (role = 'admin') => request('/api/auth/status', { role }),
  login: async (pin, role = 'admin') => {
    const data = await request('/api/auth/login', {
      method: 'POST',
      auth: false,
      body: { pin, role },
    });
    if (data?.token) {
      saveOwnTokenRecord(role, data.token, data.expires_at);
    }
    return data;
  },
  logout: async (role = 'admin') => {
    const ownToken = getOwnTokenRecord(role)?.token || '';
    try {
      if (ownToken) {
        await request('/api/auth/logout', { method: 'POST', tokenOverride: ownToken });
      }
    } finally {
      clearOwnTokenRecord(role);
    }
    return { ok: true };
  },
  changePin: (currentPin, newPin, confirmPin) =>
    request('/api/auth/pin', {
      method: 'PUT',
      role: 'admin',
      body: { current_pin: currentPin, new_pin: newPin, confirm_pin: confirmPin },
    }),
  changeCourierPin: (currentAdminPin, newCourierPin, confirmCourierPin) =>
    request('/api/auth/courier-pin', {
      method: 'PUT',
      role: 'admin',
      body: {
        current_admin_pin: currentAdminPin,
        new_courier_pin: newCourierPin,
        confirm_courier_pin: confirmCourierPin,
      },
    }),
  getNetworkInfo: () => request('/api/network-info', { role: 'admin' }),
  updateStore: (payload) => request('/api/store', { method: 'PUT', role: 'admin', body: payload }),
  createOrder: (payload) => request('/api/orders', { method: 'POST', role: 'admin', body: payload }),
  updateOrder: (id, payload) =>
    request(`/api/orders/${id}`, { method: 'PATCH', role: 'admin', body: payload }),
  deleteOrder: (id) => request(`/api/orders/${id}`, { method: 'DELETE', role: 'admin' }),
  completeOrder: (id) => request(`/api/orders/${id}/complete`, { method: 'PATCH', role: 'courier' }),
  updateCourierLocation: (payload) =>
    request('/api/courier/location', { method: 'POST', role: 'courier', body: payload }),
  clearCourierLocation: () =>
    request('/api/courier/location', { method: 'DELETE', role: 'courier' }),
  geocode: (query) =>
    request(`/api/geocode?q=${encodeURIComponent(query)}`, { role: 'admin' }),
  parseMapsLink: (input) =>
    request('/api/parse-maps-link', {
      method: 'POST',
      role: 'admin',
      body: { input },
      signal:
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(20000)
          : undefined,
    }),
  getRouteGeometry: () => request('/api/route-geometry', { role: 'courier' }),
};
