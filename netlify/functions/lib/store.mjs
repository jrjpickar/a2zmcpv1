// Shared Netlify Blobs store. Falls back to memory when Blobs is not available (local tests).
import { getStore } from '@netlify/blobs';
import { sealedStore } from './data-seal.mjs';
import { localKeyedStore } from './local-store.mjs';

export const OPERATIONS_STORE = 'a2z-operations';

function memoryStore() {
  const m = new Map();
  return { async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; }, async setJSON(k, v) { m.set(k, JSON.stringify(v)); } };
}
// Docker/VM deploys set A2Z_STORE_DIR so alert settings persist on disk. Netlify deploys leave it unset.
let fallback = null;
let disk = null;
export function appStore() {
  if (process.env.A2Z_STORE_DIR) return (disk ||= sealedStore(localKeyedStore(process.env.A2Z_STORE_DIR), { store: OPERATIONS_STORE }));
  try { return sealedStore(getStore({ name: OPERATIONS_STORE, consistency: 'strong' }), { store: OPERATIONS_STORE, where: 'blobs' }); } catch { return (fallback ||= memoryStore()); }
}
export const SETTINGS_KEY = 'alerts/settings';
