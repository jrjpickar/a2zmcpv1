// Encryption for everything Jose saves. AES-256-GCM, a new random 12-byte IV per write, one HKDF key per store.
// The associated data ties a record to its store, its name and its key id, so records cannot be swapped or edited.
//
// Settings (server env only):
//   A2Z_DATA_KEY        64 hex characters. New records are sealed with it. Same value on Netlify and the VM.
//   A2Z_DATA_KEYS_READ  other keys that may only open records, separated by commas. Used while changing keys.
//   A2Z_DATA_ENCRYPT    empty or off: write readable records, open both forms. on: write sealed records, open both forms.
//                       strict: as on, and refuse a readable record (only after everything has been converted).
// Record names, times and sizes are not hidden. A missing or wrong key is always an error, never an empty record.
// Guide: docs/DATA-ENCRYPTION.md. No imports from this project: the JOSE task runtime uses this file alone.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const VERSION = 1;
export const CHECK_KEY = 'encryption/check';
const HEX = /^[0-9a-f]{64}$/i;

export class DataLockedError extends Error {
  constructor(reason) {
    super('Saved data is locked. ' + reason);
    this.name = 'DataLockedError';
    this.code = 'A2Z_DATA_LOCKED';
    this.status = 503;
  }
}
export const isLocked = error => error?.code === 'A2Z_DATA_LOCKED';
// For reads that may fail quietly. Locked data must never look like "nothing saved".
export const nullUnlessLocked = error => { if (isLocked(error)) throw error; return null; };

const parsed = new Map();
function keyEntry(hex) {
  const secret = Buffer.from(hex, 'hex');
  return { id: Buffer.from(hkdfSync('sha256', secret, 'a2z-data', 'key id v1', 4)).toString('hex'), secret, stores: new Map() };
}
// { mode, write, ring }. Throws DataLockedError when a setting is wrong, so a typing error never turns encryption off.
export function dataSettings(env = process.env) {
  const text = [env.A2Z_DATA_ENCRYPT, env.A2Z_DATA_KEY, env.A2Z_DATA_KEYS_READ].map(value => String(value ?? '').trim());
  const signature = text.join('|');
  const known = parsed.get(signature);
  if (known) return known;
  const mode = text[0].toLowerCase() || 'off';
  if (!['off', 'on', 'strict'].includes(mode)) throw new DataLockedError('A2Z_DATA_ENCRYPT must be on, strict or off.');
  const others = text[2].split(/[\s,]+/).filter(Boolean);
  if (text[1] && !HEX.test(text[1])) throw new DataLockedError('A2Z_DATA_KEY must be 64 hex characters.');
  if (others.some(value => !HEX.test(value))) throw new DataLockedError('A2Z_DATA_KEYS_READ must hold keys of 64 hex characters.');
  if (mode !== 'off' && !text[1]) throw new DataLockedError('A2Z_DATA_ENCRYPT is on and A2Z_DATA_KEY is missing.');
  const write = text[1] ? keyEntry(text[1]) : null;
  const settings = { mode, sealing: mode !== 'off', write, ring: [...(write ? [write] : []), ...others.map(keyEntry)] };
  if (parsed.size > 20) parsed.clear();
  parsed.set(signature, settings);
  return settings;
}

// Safe to show: the key id is derived one way from the key. Both servers must show the same id.
export function dataStatus(env = process.env) {
  try {
    const { mode, write } = dataSettings(env);
    return { encryption: mode === 'off' && write ? 'ready' : mode, encryptionKey: write?.id ?? null };
  } catch { return { encryption: 'wrong-setting', encryptionKey: null }; }
}

function storeKey(entry, store) {
  if (!entry.stores.has(store)) entry.stores.set(store, Buffer.from(hkdfSync('sha256', entry.secret, 'a2z-data', 'aes-256-gcm v1 ' + store, 32)));
  return entry.stores.get(store);
}
// The VM keeps a record "a/b" in the file "a__b.json", so both spellings mean the same record here.
const bound = (store, name, id) => Buffer.from(JSON.stringify(['a2z-data', VERSION, store, name.replaceAll('/', '__'), id]));

export const isSealed = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'a2z_sealed');

export function sealValue(settings, store, name, value) {
  const { write } = settings;
  if (!write) throw new DataLockedError('A2Z_DATA_KEY is missing.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', storeKey(write, store), iv).setAAD(bound(store, name, write.id));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { a2z_sealed: VERSION, k: write.id, d: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') };
}

export function openValue(settings, store, name, record) {
  if (!isSealed(record)) {
    if (settings.mode === 'strict') throw new DataLockedError('A record is not encrypted, and only encrypted records are allowed.');
    return record;
  }
  if (record.a2z_sealed !== VERSION || typeof record.d !== 'string') throw new DataLockedError('A record has an unknown form.');
  const entry = settings.ring.find(item => item.id === record.k);
  if (!entry) throw new DataLockedError(settings.ring.length ? 'This server has a different encryption key.' : 'A2Z_DATA_KEY is missing.');
  try {
    const bytes = Buffer.from(record.d, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', storeKey(entry, store), bytes.subarray(0, 12), { authTagLength: 16 })
      .setAAD(bound(store, name, entry.id)).setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
  } catch { throw new DataLockedError('A record was changed or moved, or its key does not fit.'); }
}

// For single files (report snapshot, metric lines, JOSE task state).
export const sealFor = (env, store, name, value) => {
  const settings = dataSettings(env);
  return settings.sealing ? sealValue(settings, store, name, value) : value;
};
export const openFor = (env, store, name, value) => openValue(dataSettings(env), store, name, value);

// The form a record should have now: sealed with the current key when encryption is on, readable when it is off.
// state: same, changed, or locked (cannot be opened; the record is left alone).
export function convertValue(settings, store, name, value) {
  const sealed = isSealed(value);
  if (settings.sealing ? sealed && value.k === settings.write.id : !sealed) return { state: 'same', value };
  try {
    const open = openValue({ ...settings, mode: 'on' }, store, name, value);
    return { state: 'changed', value: settings.sealing ? sealValue(settings, store, name, open) : open };
  } catch (error) {
    if (!isLocked(error)) throw error;
    return { state: 'locked', value };
  }
}

let lastLog = 0;
function report(error, store) {
  if (isLocked(error) && Date.now() - lastLog > 60000) { lastLog = Date.now(); console.error(store + ': ' + error.message); }
  return error;
}

const passed = new Map(); // where -> { until } or { pending }
const passedByStore = new WeakMap();

// Wraps any key/value store (getWithMetadata or get, setJSON with conditions, delete, list). Callers see plain values.
// Before a write that could replace a record nobody read, the small CHECK_KEY record must open with this server's keys.
// The first sealing server creates it. A server with a missing or different key therefore cannot overwrite anything.
// where: a stable name for the storage place, so the check runs once per process and not once per request.
export function sealedStore(inner, { store, env = process.env, where = null, check = true }) {
  const checks = where ? passed : passedByStore.get(inner) || passedByStore.set(inner, new Map()).get(inner);
  const readRaw = async (name, options) => {
    if (inner.getWithMetadata) return inner.getWithMetadata(name, options);
    const data = await inner.get(name, options);
    return data === null || data === undefined ? null : { data };
  };
  let sawLock = false;
  const idOf = settings => [store, where, settings.mode, ...settings.ring.map(entry => entry.id)].join('|');
  const open = (settings, name, record) => {
    try { return openValue(settings, store, name, record); }
    catch (error) {
      sawLock = true;
      const id = idOf(settings);
      if (checks.get(id)?.until < Infinity) checks.delete(id); // a short pass does not outlive a locked record
      throw report(error, store);
    }
  };
  async function probe(settings) {
    let entry;
    try { entry = await readRaw(CHECK_KEY, { type: 'json' }); }
    catch (error) {
      // The VM outbox queues writes while storage is down, and never lets a queued write replace a record it has not seen.
      if (inner.flush && !sawLock) return Date.now() + 30000;
      // No data key here and nothing locked was seen: this server behaves as it did before encryption existed.
      if (!settings.ring.length && !sawLock) return 0;
      throw error;
    }
    if (!entry && settings.sealing) {
      const saved = await inner.setJSON(CHECK_KEY, sealValue(settings, store, CHECK_KEY, { ok: true }), { onlyIfNew: true });
      if (saved?.modified !== false) return Infinity;
      entry = await readRaw(CHECK_KEY, { type: 'json' });
    }
    if (!entry) return Date.now() + (settings.ring.length ? 60000 : 5000); // nobody has encrypted yet; look again later
    open({ ...settings, mode: 'on' }, CHECK_KEY, entry.data);
    sawLock = false;
    return Infinity;
  }
  async function verify(settings, fresh = false) {
    const id = idOf(settings);
    const seen = checks.get(id);
    if (seen?.pending) return seen.pending;
    if (!fresh && seen?.until > Date.now()) return;
    const pending = probe(settings).then(until => { checks.set(id, { until }); }, error => { checks.delete(id); throw error; });
    checks.set(id, { pending });
    return pending;
  }
  const wrapped = {
    async getWithMetadata(name, options) {
      const settings = dataSettings(env);
      const entry = await readRaw(name, options);
      return entry && entry.data !== null && entry.data !== undefined ? { ...entry, data: open(settings, name, entry.data) } : entry;
    },
    async get(name, options) { return (await wrapped.getWithMetadata(name, options))?.data ?? null; },
    async setJSON(name, value, options, ...rest) {
      const settings = dataSettings(env);
      // Without sealing, a conditional write is already safe: it needs a successful read, or an empty place.
      if (check && (settings.sealing || !(options?.onlyIfMatch || options?.onlyIfNew))) await verify(settings);
      return inner.setJSON(name, settings.sealing ? sealValue(settings, store, name, value) : value, options, ...rest);
    },
    async verifyKey() { return verify(dataSettings(env), true); },
  };
  if (inner.delete) wrapped.delete = async (...args) => {
    const settings = dataSettings(env);
    if (check) await verify(settings);
    return inner.delete(...args);
  };
  if (inner.list) wrapped.list = options => inner.list(options);
  if (inner.flush) {
    wrapped.flush = () => inner.flush();
    Object.defineProperty(wrapped, 'degraded', { get: () => inner.degraded });
  }
  // Start the check beside the caller's first read, so the first write does not wait for it.
  if (check) try { const settings = dataSettings(env); if (settings.sealing) void verify(settings).catch(() => {}); } catch { /* the first read or write reports it */ }
  return wrapped;
}
