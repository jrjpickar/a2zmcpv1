// Moves saved records to the form the settings ask for: encrypted with the current key when A2Z_DATA_ENCRYPT is on,
// readable when it is off. Safe to stop and run again: a finished record is skipped. Reports counts, never names or content.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CHECK_KEY, convertValue, dataSettings, openValue } from './data-seal.mjs';

const SHARED = 'a2z-jarvis';
const zero = () => ({ total: 0, same: 0, changed: 0, busy: 0, locked: 0, damaged: 0 });

// Files written by localKeyedStore, for the start of the VM server only: nothing else may write them at the same time.
// The outbox folder holds copies of shared records ("mirror/<name>") and a queue of writes ("outbox").
export function convertLocalFiles(directory, { env = process.env, store }) {
  const counts = zero();
  const settings = dataSettings(env);
  if (!settings.ring.length || !existsSync(directory)) return counts; // no data key: leave the files exactly as they are
  for (const file of readdirSync(directory)) {
    const path = join(directory, file);
    // Left by a write that was cut off. It was never the current record.
    if (/\.json\.[0-9a-f-]{36}$/.test(file)) { rmSync(path, { force: true }); continue; }
    if (!file.endsWith('.json') || file === 'report-snapshot.json') continue;
    counts.total++;
    let row;
    try { row = JSON.parse(readFileSync(path, 'utf8')); if (!row || typeof row !== 'object') throw new Error(); }
    catch { counts.damaged++; continue; }
    const states = [];
    const convert = (of, name, value) => { const next = convertValue(settings, of, name, value); states.push(next.state); return next.value; };
    const name = file.slice(0, -5).replaceAll('%3A', ':');
    if (name === 'outbox' && Array.isArray(row.data)) {
      row.data = row.data.map(entry => entry.method === 'setJSON' ? { ...entry, args: [entry.args[0], convert(SHARED, entry.args[0], entry.args[1]), ...entry.args.slice(2)] } : entry);
    } else if (name.startsWith('mirror__')) {
      if (row.data?.entry && row.data.entry.data != null) row.data.entry.data = convert(SHARED, name.slice(8), row.data.entry.data);
    } else if (row.data != null) row.data = convert(store, name, row.data);
    // With encryption off and the right key, the key check record has done its work. A readable copy would prove nothing later.
    if (!settings.sealing && states[0] === 'changed' && name.endsWith(CHECK_KEY.replaceAll('/', '__'))) { rmSync(path, { force: true }); counts.changed++; continue; }
    if (states.includes('changed')) {
      const pending = path + '.' + randomUUID();
      writeFileSync(pending, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
      renameSync(pending, path);
    }
    counts[states.includes('locked') ? 'locked' : states.includes('changed') ? 'changed' : 'same']++;
  }
  return counts;
}

// A shared store while both servers are running. Every write is conditional on the version just read, so a newer change by a person
// always wins; that record is then read again. names: an async iterator of { key, sealed, k } or { key }.
// keepEtag: Supabase can keep the version id. The content is the same, so a save that is in progress elsewhere still succeeds.
export async function convertStore(raw, names, { env = process.env, store, apply = false, keepEtag = false, parallel = 4 }) {
  const settings = dataSettings(env);
  const counts = zero();
  let sawCheck = false;
  const current = row => 'sealed' in row && (settings.sealing ? row.sealed && row.k === settings.write.id : !row.sealed);
  async function one(row) {
    if (row.key === CHECK_KEY) { sawCheck = true; return; }
    counts.total++;
    if (current(row)) { counts.same++; return; }
    for (let attempt = 0; attempt < 5; attempt++) {
      const entry = await raw.getWithMetadata(row.key, { type: 'json' });
      if (!entry || entry.data === null || entry.data === undefined) { counts.total--; return; } // deleted meanwhile
      const next = convertValue(settings, store, row.key, entry.data);
      if (next.state !== 'changed') { counts[next.state]++; return; }
      // Open what is about to be written and compare, before the old form is replaced.
      const before = convertValue({ ...settings, sealing: false }, store, row.key, entry.data).value;
      if (JSON.stringify(openValue({ ...settings, mode: 'on' }, store, row.key, next.value)) !== JSON.stringify(before)) { counts.damaged++; return; }
      if (!apply) { counts.changed++; return; }
      const saved = await raw.setJSON(row.key, next.value, { onlyIfMatch: entry.etag }, ...(keepEtag ? [entry.etag] : []));
      if (saved?.modified) { counts.changed++; return; }
    }
    counts.busy++;
  }
  const running = new Set();
  let failure = null;
  for await (const row of names) {
    if (failure) break;
    const job = one(row).catch(error => { failure ||= error; }).finally(() => running.delete(job));
    running.add(job);
    if (running.size >= parallel) await Promise.race(running);
  }
  await Promise.all(running);
  if (failure) throw failure;
  // The key check record goes last: re-made with the current key, or removed when everything is readable again.
  if (apply && sawCheck && !counts.busy && !counts.locked && !counts.damaged) {
    const entry = await raw.getWithMetadata(CHECK_KEY, { type: 'json' });
    if (entry && !settings.sealing) await raw.delete(CHECK_KEY);
    else if (entry) {
      const next = convertValue(settings, store, CHECK_KEY, entry.data);
      if (next.state === 'changed') await raw.setJSON(CHECK_KEY, next.value, { onlyIfMatch: entry.etag });
    }
  }
  return counts;
}

export async function* supabaseNames(raw) {
  let after = '';
  for (;;) {
    const rows = await raw.page(after);
    if (!rows.length) return;
    yield* rows.map(row => ({ key: row.key, sealed: row.sealed !== null && row.sealed !== undefined, k: row.k }));
    after = rows.at(-1).key;
  }
}
export async function* blobNames(raw) {
  for await (const page of raw.list({ paginate: true })) yield* page.blobs.map(({ key }) => ({ key }));
}
