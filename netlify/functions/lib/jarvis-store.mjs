// Storage for JARVIS. Netlify Blobs (store "a2z-jarvis", strong consistency) by default.
// Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to use the Supabase table a2z_jarvis_kv instead
// (see supabase/migrations). Both adapters expose getWithMetadata, setJSON with conditional writes, and delete.
// Everything is encrypted by lib/data-seal.mjs when that is turned on. Only openRawJarvisStore gives the bytes as stored.
import { randomUUID } from 'node:crypto';
import { sealedStore } from './data-seal.mjs';

export const STORE_NAME = 'a2z-jarvis';
const TABLE = 'a2z_jarvis_kv';

export function assertJarvisKey(key) {
  if (typeof key !== 'string' || !key.length || key.length > 1024 || /(?:^|[/:])(?:lcp(?:[-_]jarvis(?:_kv)?)?)(?:$|[/:])/i.test(key)) {
    throw new TypeError('Invalid A2Z memory key.');
  }
}

export function supabaseStore({ url, key, fetchImpl = fetch, table = TABLE }) {
  if (table !== TABLE) throw new TypeError('Invalid A2Z memory table.');
  const base = new URL('/rest/v1/' + TABLE, url);
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('SUPABASE_URL must use HTTPS.');
  const headers = (extra = {}) => ({ apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json', ...extra });
  const at = (query = {}) => {
    const target = new URL(base);
    for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
    return target;
  };
  async function send(target, init) {
    const response = await fetchImpl(target, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (response.status === 409) { await response.body?.cancel(); return null; }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Supabase HTTP ' + response.status);
    }
    return response;
  }
  return {
    async getWithMetadata(key) {
      assertJarvisKey(key);
      const response = await send(at({ key: 'eq.' + key, select: 'data,etag' }), { headers: headers() });
      const [row] = await response.json();
      return row ? { data: row.data, etag: row.etag } : null;
    },
    async setJSON(key, data, condition = {}, etag = randomUUID()) {
      assertJarvisKey(key);
      const row = { key, data, etag, updated_at: new Date().toISOString() };
      if (condition.onlyIfNew) {
        const response = await send(at(), { method: 'POST', headers: headers({ prefer: 'return=minimal' }), body: JSON.stringify(row) });
        return response ? { modified: true, etag } : { modified: false };
      }
      if (condition.onlyIfMatch) {
        const response = await send(at({ key: 'eq.' + key, etag: 'eq.' + condition.onlyIfMatch }),
          { method: 'PATCH', headers: headers({ prefer: 'return=representation' }), body: JSON.stringify({ data, etag, updated_at: row.updated_at }) });
        const rows = response ? await response.json() : [];
        return rows.length ? { modified: true, etag } : { modified: false };
      }
      await send(at({ on_conflict: 'key' }), { method: 'POST', headers: headers({ prefer: 'resolution=merge-duplicates,return=minimal' }), body: JSON.stringify(row) });
      return { modified: true, etag };
    },
    async delete(key, etag) {
      assertJarvisKey(key);
      await send(at({ key: 'eq.' + key, ...(etag ? { etag: 'eq.' + etag } : {}) }), { method: 'DELETE', headers: headers({ prefer: 'return=minimal' }) });
    },
    // Names and encryption state of the next records after a name, in order. For server/encrypt-data.mjs.
    async page(after = '', limit = 200) {
      const response = await send(at({ select: 'key,sealed:data->>a2z_sealed,k:data->>k', order: 'key.asc', limit, ...(after && { key: 'gt.' + after }) }), { headers: headers() });
      return response.json();
    },
  };
}

export async function openJarvisStore(env = process.env) {
  return sealedStore(await openRawJarvisStore(env), { store: STORE_NAME, env, where: env.SUPABASE_URL?.trim() || 'blobs' });
}

export const sharedStoreRequired = env => env.REQUIRE_SHARED_MEMORY === '1' ||
  (env.NODE_ENV === 'production' && env.DATA_MODE !== 'sample');
export const sharedStoreConfigured = env => Boolean(env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim());

export async function openRawJarvisStore(env = process.env) {
  const url = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (url && key) return supabaseStore({ url, key });
  if (url || key || sharedStoreRequired(env)) throw new Error('A2Z JARVIS Supabase storage is required. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  const { getStore } = await import('@netlify/blobs');
  const store = getStore({ name: STORE_NAME, consistency: 'strong' });
  return {
    getWithMetadata(key, options) { assertJarvisKey(key); return store.getWithMetadata(key, { type: 'json', ...options }); },
    setJSON(key, value, options) { assertJarvisKey(key); return store.setJSON(key, value, options); },
    delete(key) { assertJarvisKey(key); return store.delete(key); },
    list(options) { return store.list(options); },
  };
}
