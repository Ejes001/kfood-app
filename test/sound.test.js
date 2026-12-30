import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDeduplicator,
  formatOrderCodeForSpeech,
  formatOrderCompletedSpeech,
  formatOrderCreatedSpeech,
  formatRupiahForSpeech,
} from '../public/js/sound.js';

test('formatOrderCodeForSpeech memformat kode pesanan agar terbaca natural', () => {
  assert.equal(formatOrderCodeForSpeech('KAS-006'), 'KAS 6');
  assert.equal(formatOrderCodeForSpeech('KAS-012'), 'KAS 12');
  assert.equal(formatOrderCodeForSpeech('KAS-100'), 'KAS 100');
  assert.equal(formatOrderCodeForSpeech(''), 'tanpa kode');
});

test('formatRupiahForSpeech memformat nominal rupiah natural untuk TTS id-ID', () => {
  assert.equal(formatRupiahForSpeech(0), '0 rupiah');
  assert.equal(formatRupiahForSpeech(64000), '64 ribu rupiah');
  assert.equal(formatRupiahForSpeech(157600), '157 ribu 600 rupiah');
  assert.equal(formatRupiahForSpeech(1000000), '1 juta rupiah');
  assert.equal(formatRupiahForSpeech(1250000), '1 juta 250 ribu rupiah');
  assert.equal(formatRupiahForSpeech(500), '500 rupiah');
});

test('formatOrderCreatedSpeech menyusun kalimat sesuai peran Kurir dan Admin', () => {
  const unpaid = { customer_name: 'Budi', payment_status: 'BELUM_LUNAS', total_amount: 64000 };
  const paid = { customer_name: 'Siti', payment_status: 'LUNAS', total_amount: 87000 };

  assert.equal(
    formatOrderCreatedSpeech(unpaid, 'kurir'),
    'Pesanan baru masuk, Budi. Belum lunas, 64 ribu rupiah.'
  );
  assert.equal(
    formatOrderCreatedSpeech(paid, 'kurir'),
    'Pesanan baru masuk, Siti. Sudah lunas.'
  );
  assert.equal(
    formatOrderCreatedSpeech(unpaid, 'admin'),
    'Pesanan baru Budi berhasil ditambahkan.'
  );
});

test('formatOrderCompletedSpeech menyusun kalimat sesuai peran Admin dan Kurir', () => {
  const order = { order_code: 'KAS-006', customer_name: 'Budi' };
  assert.equal(
    formatOrderCompletedSpeech(order, 'admin'),
    'Pesanan KAS 6, atas nama Budi, berhasil selesai diantar.'
  );
  assert.equal(
    formatOrderCompletedSpeech(order, 'kurir'),
    'Pesanan Budi berhasil selesai diantar.'
  );
});

test('createDeduplicator mencegah suara ganda dalam jendela 5 detik', () => {
  let now = 1000;
  const dedup = createDeduplicator({ windowMs: 5000, nowFn: () => now });

  assert.equal(dedup.shouldProcess('order:created', 42), true);
  now = 2500;
  assert.equal(dedup.shouldProcess('order:created', 42), false); // duplikat SSE echo
  assert.equal(dedup.shouldProcess('order:completed', 42), true); // event berbeda tetap boleh
  assert.equal(dedup.shouldProcess('order:created', 43), true); // order berbeda tetap boleh

  now = 6500; // >5 detik setelah 1000
  assert.equal(dedup.shouldProcess('order:created', 42), true);
});
