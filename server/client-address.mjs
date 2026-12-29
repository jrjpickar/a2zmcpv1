// Trust CF-Connecting-IP only from explicitly configured immediate proxy peers.
import { isIP } from 'node:net';

export function normalizeAddress(value) {
  if (typeof value !== 'string') return null;
  const ip = value.trim();
  if (!ip || ip.includes('%')) return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  // URL canonicalizes IPv6, including IPv4-mapped socket addresses.
  const canonical = new URL('http://[' + ip + ']/').hostname.slice(1, -1).toLowerCase();
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function clientAddress(peer, headers, env = process.env) {
  const address = normalizeAddress(peer);
  if (!address) return 'unknown';
  const trusted = String(env.A2Z_TRUSTED_PROXY_IPS || '').split(',')
    .map(normalizeAddress).filter(Boolean);
  if (!trusted.includes(address)) return address;
  return normalizeAddress(headers?.['cf-connecting-ip']) || address;
}
