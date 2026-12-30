import crypto from 'node:crypto';

/**
 * Verifikasi PIN hash lama format scrypt$<salt>$<hex> dari database v1.0/v1.1 lokal.
 * Hanya dipakai sebagai jalur migrasi: setelah login berhasil, hash langsung diganti
 * ke PBKDF2-SHA256 + pepper (lihat shared/auth.js). Tidak ada cookie/session map lama.
 */
export function verifyLegacyScryptPin(pin, storedHash) {
  if (typeof pin !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex || !/^[0-9a-f]+$/i.test(hashHex)) return false;

  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(pin, salt, expected.length);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
