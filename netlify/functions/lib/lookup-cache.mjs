// Read-through cache for Jose lookups (Desk, job search, texts, dispatch).
//
// Goals: answer from a recent result when that is safe, send one upstream request when the same question is asked twice at once,
// and never let one person's result answer another person's question.
// The key always carries the user, the permission scope, the source and the normalized query, so none of them can leak across.
// Freshness is by data type. Writes are never cached and clear the user's entries for the record they touched.
// When the source fails and an older copy exists, the copy is returned marked stale so Jose can say so.
import { createHash } from 'node:crypto';

// Seconds a result may be reused, by kind. Short for anything that changes while the caller watches, none for confirmation reads.
export const FRESH_MS = Object.freeze({ job: 30000, list: 60000, texts: 15000, dispatch: 60000, contact: 300000, confirm: 0 });
export const STALE_OK_MS = 5 * 60000;
const MAX_ENTRIES = 200;
const MAX_INFLIGHT = 4;

export const scopeOf = access => [access?.admin ? 'a' : '-', access?.mailbox ? 'm' : '-'].join('');
export function cacheKey({ user, scope, source, query }) {
  return createHash('sha256').update(JSON.stringify([user || 'anon', scope || '', source, String(query ?? '').toLowerCase().replace(/\s+/g, ' ').trim()])).digest('hex');
}
// "refresh", "check again" and the like ask for new data. Anything that is about to be written reads fresh too.
export const wantsFresh = text => /\b(?:refresh|re-?check|check again|fresh|up to date|double check|latest version)\b/i.test(String(text || ''));

export function createLookupCache({ now = Date.now, maxInflight = MAX_INFLIGHT } = {}) {
  const entries = new Map();
  const inflight = new Map();
  const stats = { hits: 0, misses: 0, joined: 0, stale: 0, upstream: 0 };
  let active = 0;
  const waiting = [];
  const slot = async () => {
    if (active >= maxInflight) await new Promise(resolve => waiting.push(resolve));
    active++;
  };
  const release = () => { active--; waiting.shift()?.(); };
  const trim = () => { while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value); };

  // load() does the real request once. Returns { value, cache: 'hit'|'miss'|'joined'|'stale', ageMs }.
  async function read(parts, kind, load, { fresh = false } = {}) {
    const key = cacheKey(parts);
    const ttl = FRESH_MS[kind] ?? 0;
    const entry = entries.get(key);
    if (!fresh && ttl > 0 && entry && entry.at > now() - ttl) { stats.hits++; return { value: entry.value, cache: 'hit', ageMs: now() - entry.at }; }
    if (inflight.has(key)) { stats.joined++; return { ...(await inflight.get(key)), cache: 'joined' }; }
    stats.misses++;
    const run = (async () => {
      await slot();
      try {
        stats.upstream++;
        const value = await load();
        if (ttl > 0 && value?.cacheable !== false) { entries.set(key, { value, at: now(), user: parts.user, record: parts.record }); trim(); }
        return { value, ageMs: 0 };
      } finally { release(); }
    })();
    inflight.set(key, run);
    try {
      return { ...(await run), cache: 'miss' };
    } catch (error) {
      if (entry && entry.at > now() - STALE_OK_MS && error?.name !== 'AbortError') { stats.stale++; return { value: entry.value, cache: 'stale', ageMs: now() - entry.at }; }
      throw error;
    } finally {
      inflight.delete(key);
    }
  }
  // After a write by this user, their cached reads are dropped. Other users' entries age out on their own short lifetimes.
  function invalidate(user) {
    for (const [key, entry] of entries) if (entry.user === user) entries.delete(key);
  }
  return { read, invalidate, stats, size: () => entries.size };
}

export const staleNote = ageMs => ' That is from about ' + Math.max(1, Math.round(ageMs / 60000)) + ' minute' + (ageMs >= 90000 ? 's' : '') + " ago because the live check didn't answer, so it may be out of date.";
