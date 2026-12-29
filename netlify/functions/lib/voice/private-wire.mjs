import { isIP } from 'node:net';

export const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export const validScope = scope => scope?.dataClass === 'a2z' && scope.orgId === 'a2z' && validId(scope.deviceId);
export const validSecret = secret => typeof secret === 'string' && secret.length >= 32 && secret.length <= 1024 && !/[\s\x00-\x1f\x7f]/.test(secret);
export const loopback = host => host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
export function privateAddress(host) {
  if (loopback(host)) return true;
  if (isIP(host) === 6) return /^[fF][cCdD][0-9a-fA-F]{2}:/.test(host);
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
export const validWav = bytes => Buffer.isBuffer(bytes) && bytes.length >= 44 &&
  bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
export const AUDIO_MAX = 8 * 1024 * 1024;
export const TEXT_MAX = 16000;
export function voiceError(code) {
  return Object.assign(new Error('Private voice worker request failed.'), { code });
}
