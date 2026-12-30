import os from 'node:os';

/**
 * Mengumpulkan alamat IPv4 LAN aktif agar HP Kurir di Wi-Fi yang sama
 * dapat langsung membuka server yang berjalan di laptop Admin.
 */
export function getLanAddresses(port) {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      // Lewati link-local (169.254.x.x) yang biasanya bukan Wi-Fi router aktif
      if (entry.address.startsWith('169.254.')) continue;
      addresses.push({
        interface: name,
        ip: entry.address,
        url: `http://${entry.address}:${port}`,
      });
    }
  }

  return addresses;
}
