// Backup Groq API keys, added by the owner on the Alerts page (/api/groq-keys).
// Each key is sealed with AES-256-GCM before storage. The storage record holds only ciphertext, a label and a date.
// The sealing key comes from A2Z_VAULT_KEY (64 hex characters, server env only), so storage alone never reveals a key.
// Keys are used in one place: the Authorization header of a request to https://api.groq.com (withBackupKeys). They are never put
// in a prompt, a tool, a log, an error or an MCP result. No MCP tool or agent imports the functions that read them.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { update } from './jarvis-memory.mjs';
import { openJarvisStore } from './jarvis-store.mjs';

export const VAULT_KEY = 'vault/groq';
export const MAX_KEYS = 5;
const GROQ_ORIGIN = 'https://api.groq.com';
const KEY = /^gsk_[A-Za-z0-9]{20,200}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const ID = /^[a-f0-9]{16}$/;
const TTL = 30000;
const empty = () => ({ keys: [] });

const secretOf = env => (/^[0-9a-f]{64}$/i.test(env?.A2Z_VAULT_KEY?.trim() || '') ? Buffer.from(env.A2Z_VAULT_KEY.trim(), 'hex') : null);
export const vaultReady = env => Boolean(secretOf(env));
const sealing = env => {
  const secret = secretOf(env);
  if (!secret) throw new Error('Vault is not configured.');
  return Buffer.from(hkdfSync('sha256', secret, 'a2z-groq-vault', 'aes-256-gcm v1', 32));
};
const bound = id => Buffer.from('a2z-groq-vault-v1:' + id); // ties the ciphertext to its record, so records cannot be swapped

function seal(env, id, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealing(env), iv).setAAD(bound(id));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

// null when the record was changed or was sealed with another A2Z_VAULT_KEY.
function unseal(env, entry) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', sealing(env), Buffer.from(entry.iv, 'base64'), { authTagLength: 16 })
      .setAAD(bound(entry.id)).setAuthTag(Buffer.from(entry.tag, 'base64'));
    const value = Buffer.concat([decipher.update(Buffer.from(entry.data, 'base64')), decipher.final()]).toString('utf8');
    return KEY.test(value) ? value : null;
  } catch { return null; }
}

const read = async store => (await store.getWithMetadata(VAULT_KEY))?.data?.keys ?? [];
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// What the owner sees: never the key, only its last four characters.
export async function listBackupKeys(store, env) {
  return (await read(store)).map(entry => {
    const value = unseal(env, entry);
    return { id: entry.id, label: entry.label, addedAt: entry.addedAt, ending: value ? value.slice(-4) : null, usable: Boolean(value) };
  });
}

export function checkInput({ label, key } = {}) {
  if (typeof label !== 'string' || !LABEL.test(label.trim())) throw new RangeError('Give the key a name: letters, numbers, spaces, dots or dashes (40 at most).');
  if (typeof key !== 'string' || !KEY.test(key.trim())) throw new RangeError('That is not a Groq API key. It starts with gsk_.');
  return { label: label.trim(), key: key.trim() };
}

export async function addBackupKey(store, env, input, now = Date.now()) {
  const { label, key } = checkInput(input);
  if (env.GROQ_API_KEY?.trim() && same(key, env.GROQ_API_KEY.trim())) throw new RangeError('That is already the main Groq key.');
  const id = randomBytes(8).toString('hex');
  const entry = { id, label, addedAt: new Date(now).toISOString(), ...seal(env, id, key) };
  await update(store, VAULT_KEY, empty, state => {
    if (state.keys.length >= MAX_KEYS) throw new RangeError('At most ' + MAX_KEYS + ' backup keys. Remove one first.');
    if (state.keys.some(item => { const value = unseal(env, item); return value && same(value, key); })) throw new RangeError('That key is already saved.');
    state.keys.push(entry);
  });
  forget(env);
}

export async function removeBackupKey(store, env, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new RangeError('Unknown key.');
  await update(store, VAULT_KEY, empty, state => {
    const next = state.keys.filter(item => item.id !== id);
    if (next.length === state.keys.length) throw new RangeError('Unknown key.');
    state.keys = next;
  });
  forget(env);
}

// ---------------- use ----------------
let loaded = new WeakMap(); // env -> { until, values }
const resting = new Map(); // key -> time it may be tried again, in this process only
export const forget = env => { loaded.delete(env); };
export const resetVaultState = () => { loaded = new WeakMap(); resting.clear(); };

async function backups(env, openStore, now) {
  const hit = loaded.get(env);
  if (hit && hit.until > now) return hit.values;
  let values = [];
  try { values = (await read(await openStore())).map(entry => unseal(env, entry)).filter(Boolean); }
  catch { console.error('Backup Groq keys are unavailable.'); }
  loaded.set(env, { until: now + TTL, values });
  return values;
}

const rest = response => {
  const seconds = Number(response.headers.get('retry-after'));
  return Math.min(600000, Math.max(5000, seconds > 0 ? seconds * 1000 : 30000));
};
const modelOf = body => { try { return String(JSON.parse(body).model || ''); } catch { return typeof body?.get === 'function' ? String(body.get('model') || '') : ''; } };
const switches = status => status === 401 || status === 403 || status === 429 || status >= 500;

// Wraps fetch. Only requests to api.groq.com that carry the main key are touched. The main key is always tried first (unless Groq
// just told it to wait). When Groq rejects the key, limits it or is failing, the same request goes out again with the next backup key.
// The caller's own time limit still applies to all tries together. With no backup key, the first response is returned as is.
export function withBackupKeys(fetchImpl, { env = process.env, openStore = () => openJarvisStore(env), now = Date.now } = {}) {
  if (!vaultReady(env)) return fetchImpl;
  const wrap = backupFirst => async (url, init) => {
    let target;
    try { target = new URL(String(url)); } catch { return fetchImpl(url, init); }
    const main = env.GROQ_API_KEY?.trim();
    const headers = new Headers(init?.headers);
    if (target.origin !== GROQ_ORIGIN || !main || headers.get('authorization') !== 'Bearer ' + main) return fetchImpl(url, init);
    let response = null, error = null;
    // Limits are per model at Groq, so a key rests for this model only. A rejected key (401) rests for all of them.
    const slot = key => key + '|' + modelOf(init?.body);
    const awake = key => (resting.get(slot(key)) || 0) <= now() && (resting.get(key) || 0) <= now();
    const waits = new Map(); // key -> milliseconds until Groq takes it again, as told in this request
    // True when the reply should go back to the caller. The newest reply is kept, and the one it replaces is closed.
    const attempt = async (key, options) => {
      const previous = response;
      try { response = await fetchImpl(url, options); error = null; }
      catch (failure) { if (init?.signal?.aborted) throw failure; error = failure; return false; }
      void previous?.body?.cancel().catch(() => {});
      if (!switches(response.status)) return true;
      if (response.status === 429 && Number(response.headers.get('retry-after')) > 0) waits.set(key, Number(response.headers.get('retry-after')) * 1000);
      if (response.status === 401) resting.set(key, now() + 600000);
      else if (response.status < 500) resting.set(slot(key), now() + (response.status === 429 ? rest(response) : 600000));
      return false;
    };
    let others = backupFirst ? await backups(env, openStore, now()) : null;
    const mainFirst = !others?.length && awake(main);
    if (mainFirst && await attempt(main, init)) return response;
    others ??= await backups(env, openStore, now());
    for (const key of others.filter(awake)) {
      if (init?.signal?.aborted) break;
      headers.set('authorization', 'Bearer ' + key);
      if (await attempt(key, { ...init, headers: Object.fromEntries(headers), redirect: 'error' })) return response;
    }
    // Main was resting or held back, and no backup could answer: ask main after all.
    if (!mainFirst && !init?.signal?.aborted && await attempt(main, init)) return response;
    if (response?.status === 429 && others.length) {
      // Every account is limited. Report the one that is free first, not the one that happened to be asked last.
      const soonest = Math.min(...[main, ...others].map(key => waits.get(key) ?? Math.max(1000, (resting.get(slot(key)) || 0) - now(), (resting.get(key) || 0) - now())));
      const headers = new Headers(response.headers);
      headers.set('retry-after', String(soonest / 1000));
      void response.body?.cancel().catch(() => {});
      return new Response(null, { status: 429, headers });
    }
    if (response) return response;
    throw error;
  };
  // Past the normal daily call limits, voice.mjs uses backupFirst: the backup keys answer and the main key is the last resort.
  return Object.assign(wrap(false), { backupFirst: wrap(true), countBackups: async () => (await backups(env, openStore, now())).length });
}
