/**
 * Sistem Notifikasi Suara (Web Audio API) & Pesan Suara Bahasa Indonesia (Web Speech API)
 * tanpa file audio eksternal dan tanpa API Key.
 *
 * Helper murni (format* & createDeduplicator) diekspor agar dapat diuji di Node.js tanpa DOM.
 */

const STORAGE_KEY = 'kas_food_sound_enabled';
const DEDUP_WINDOW_MS = 5000;
const MAX_QUEUE_LENGTH = 5;

export function formatOrderCodeForSpeech(orderCode) {
  const raw = String(orderCode || '').trim();
  if (!raw) return 'tanpa kode';
  const match = raw.match(/^([A-Za-z]+)[-\s]*0*(\d+)$/);
  if (match) {
    return `${match[1].toUpperCase()} ${Number(match[2])}`;
  }
  return raw.replaceAll('-', ' ');
}

export function formatRupiahForSpeech(amount) {
  const num = Math.max(0, Math.round(Number(amount) || 0));
  if (num === 0) return '0 rupiah';

  if (num >= 1_000_000) {
    const juta = Math.floor(num / 1_000_000);
    const rest = num % 1_000_000;
    if (rest === 0) return `${juta} juta rupiah`;
    if (rest % 1000 === 0) {
      return `${juta} juta ${rest / 1000} ribu rupiah`;
    }
    return `${juta} juta ${rest} rupiah`;
  }

  if (num >= 1000) {
    const ribu = Math.floor(num / 1000);
    const rest = num % 1000;
    if (rest === 0) return `${ribu} ribu rupiah`;
    return `${ribu} ribu ${rest} rupiah`;
  }

  return `${num} rupiah`;
}

export function formatOrderCreatedSpeech(order, role = 'kurir') {
  const name = String(order?.customer_name || 'pelanggan').trim();
  if (role === 'admin') {
    return `Pesanan baru ${name} berhasil ditambahkan.`;
  }

  const isPaid = order?.payment_status === 'LUNAS';
  const payText = isPaid
    ? 'Sudah lunas.'
    : `Belum lunas, ${formatRupiahForSpeech(order?.total_amount)}.`;
  return `Pesanan baru masuk, ${name}. ${payText}`;
}

export function formatOrderCompletedSpeech(order, role = 'admin') {
  const name = String(order?.customer_name || 'pelanggan').trim();
  if (role === 'kurir') {
    return `Pesanan ${name} berhasil selesai diantar.`;
  }

  const spokenCode = formatOrderCodeForSpeech(order?.order_code);
  return `Pesanan ${spokenCode}, atas nama ${name}, berhasil selesai diantar.`;
}

export function createDeduplicator({ windowMs = DEDUP_WINDOW_MS, nowFn = () => Date.now() } = {}) {
  const seen = new Map();

  function cleanup(now) {
    for (const [key, ts] of seen.entries()) {
      if (now - ts > windowMs) {
        seen.delete(key);
      }
    }
  }

  return {
    shouldProcess(eventType, orderId) {
      const idPart = orderId === null || orderId === undefined ? '' : String(orderId);
      if (!eventType || !idPart) return true;
      const key = `${eventType}:${idPart}`;
      const now = nowFn();
      cleanup(now);
      const last = seen.get(key);
      if (last !== undefined && now - last <= windowMs) {
        return false;
      }
      seen.set(key, now);
      return true;
    },
    clear() {
      seen.clear();
    },
  };
}

function readStoredEnabled() {
  try {
    const val = window.localStorage.getItem(STORAGE_KEY);
    if (val === 'false' || val === '0') return false;
    if (val === 'true' || val === '1') return true;
  } catch {
    // abaikan jika localStorage diblokir
  }
  return true;
}

function writeStoredEnabled(enabled) {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // abaikan
  }
}

export function createNotifier({ onStateChange } = {}) {
  let enabled = typeof window !== 'undefined' ? readStoredEnabled() : false;
  let unlocked = false;
  let audioCtx = null;
  let cachedVoices = [];
  let queue = [];
  let speaking = false;
  const dedup = createDeduplicator();

  function emitState() {
    if (typeof onStateChange === 'function') {
      onStateChange({ enabled, unlocked });
    }
  }

  function ensureAudioContext() {
    if (typeof window === 'undefined') return null;
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    if (!audioCtx) {
      try {
        audioCtx = new AudioCtor();
      } catch {
        return null;
      }
    }
    return audioCtx;
  }

  function loadVoices() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
    try {
      const voices = window.speechSynthesis.getVoices();
      if (Array.isArray(voices) && voices.length > 0) {
        cachedVoices = voices;
      }
    } catch {
      // abaikan
    }
    return cachedVoices;
  }

  function pickIndonesianVoice() {
    const voices = loadVoices();
    if (voices.length === 0) return null;
    const exact = voices.find((v) => String(v.lang || '').toLowerCase() === 'id-id');
    if (exact) return exact;
    return voices.find((v) => String(v.lang || '').toLowerCase().startsWith('id')) || null;
  }

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    loadVoices();
    try {
      window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    } catch {
      // abaikan browser lama
    }
  }

  function playChimePattern(kind) {
    const ctx = ensureAudioContext();
    if (!ctx || ctx.state !== 'running') return 0;

    let notes = [];
    if (kind === 'new_order') {
      // Arpeggio ceria C5 -> E5 -> G5
      notes = [
        { freq: 523.25, start: 0, dur: 0.14 },
        { freq: 659.25, start: 0.13, dur: 0.14 },
        { freq: 783.99, start: 0.26, dur: 0.24 },
      ];
    } else if (kind === 'delivered') {
      // Konfirmasi hangat G5 -> C6
      notes = [
        { freq: 783.99, start: 0, dur: 0.14 },
        { freq: 1046.5, start: 0.13, dur: 0.26 },
      ];
    } else {
      // Ding lembut tes E5
      notes = [{ freq: 659.25, start: 0, dur: 0.22 }];
    }

    const baseTime = ctx.currentTime + 0.01;
    let maxEnd = 0;

    for (const note of notes) {
      try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(note.freq, baseTime + note.start);

        const t0 = baseTime + note.start;
        const tPeak = t0 + 0.02;
        const tEnd = t0 + note.dur;

        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.linearRampToValueAtTime(0.18, tPeak);
        gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(tEnd + 0.02);

        if (note.start + note.dur > maxEnd) maxEnd = note.start + note.dur;
      } catch {
        // abaikan error node audio
      }
    }

    return Math.round(maxEnd * 1000);
  }

  function processQueue() {
    if (speaking || queue.length === 0) return;
    if (!enabled) {
      queue = [];
      return;
    }

    const item = queue.shift();
    speaking = true;

    const chimeMs = playChimePattern(item.kind);
    const speakDelay = chimeMs > 0 ? Math.min(chimeMs + 40, 480) : 0;

    const finishItem = () => {
      speaking = false;
      if (queue.length > 0) {
        setTimeout(processQueue, 180);
      }
    };

    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !item.text) {
      setTimeout(finishItem, Math.max(speakDelay, 120));
      return;
    }

    setTimeout(() => {
      if (!enabled) {
        queue = [];
        speaking = false;
        return;
      }

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        finishItem();
      };

      // Pengaman jika browser HP tidak menembakkan onend
      const safetyTimer = setTimeout(done, 7500);

      try {
        const utterance = new SpeechSynthesisUtterance(item.text);
        utterance.lang = 'id-ID';
        utterance.rate = 1.0;
        utterance.pitch = 1.0;
        utterance.volume = 1.0;

        const indoVoice = pickIndonesianVoice();
        if (indoVoice) {
          utterance.voice = indoVoice;
        }

        utterance.onend = done;
        utterance.onerror = done;

        window.speechSynthesis.speak(utterance);
      } catch {
        done();
      }
    }, speakDelay);
  }

  function enqueue(kind, text) {
    if (!enabled) return false;
    if (queue.length >= MAX_QUEUE_LENGTH) {
      queue.shift();
    }
    queue.push({ kind, text });
    processQueue();
    return true;
  }

  async function unlock() {
    if (typeof window === 'undefined') return false;
    let didUnlock = false;

    const ctx = ensureAudioContext();
    if (ctx) {
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          // abaikan
        }
      }
      if (ctx.state === 'running') {
        didUnlock = true;
      }
    }

    if ('speechSynthesis' in window) {
      try {
        loadVoices();
        // Warm-up ringan saat sentuhan pertama pengguna di browser seluler
        if (!unlocked && ctx && ctx.state === 'running') {
          window.speechSynthesis.resume?.();
        }
        didUnlock = true;
      } catch {
        // abaikan
      }
    }

    if (didUnlock && !unlocked) {
      unlocked = true;
      emitState();
    }
    return unlocked;
  }

  function setEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    writeStoredEnabled(enabled);
    if (!enabled) {
      queue = [];
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // abaikan
        }
      }
    }
    emitState();
  }

  async function toggle() {
    const next = !enabled;
    setEnabled(next);
    if (next) {
      await unlock();
    }
    return next;
  }

  async function testSound() {
    if (!enabled) {
      setEnabled(true);
    }
    await unlock();
    enqueue('test', 'Suara notifikasi Kurir KAS Food aktif.');
  }

  function notifyOrderCreated(order, { role = 'kurir' } = {}) {
    if (!enabled || !order) return false;
    if (!dedup.shouldProcess('order:created', order.id)) return false;
    const text = formatOrderCreatedSpeech(order, role);
    return enqueue('new_order', text);
  }

  function notifyOrderCompleted(order, { role = 'admin' } = {}) {
    if (!enabled || !order) return false;
    if (!dedup.shouldProcess('order:completed', order.id)) return false;
    const text = formatOrderCompletedSpeech(order, role);
    return enqueue('delivered', text);
  }

  // Emit state awal agar UI sinkron
  emitState();

  return {
    isEnabled: () => enabled,
    isUnlocked: () => unlocked,
    setEnabled,
    toggle,
    unlock,
    testSound,
    notifyOrderCreated,
    notifyOrderCompleted,
  };
}
