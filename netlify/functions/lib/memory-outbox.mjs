import { randomUUID } from 'node:crypto';
import { assertJarvisKey } from './jarvis-store.mjs';

export function withMemoryOutbox(remote, disk) {
  const queueKey = 'outbox';
  const securityKey = key => key === 'config:users' || key.startsWith('admin-link/');
  let pending = Promise.resolve();
  let degraded = false;
  const serial = run => {
    const result = pending.then(run);
    pending = result.catch(() => {});
    return result;
  };
  const queue = async () => (await disk.getWithMetadata(queueKey))?.data || [];
  async function replay() {
    const entries = await queue();
    let conflicts = 0;
    while (entries.length) {
      const entry = entries[0];
      if (securityKey(entry.args[0])) { entries.shift(); await disk.setJSON(queueKey, entries); console.warn('Discarded an obsolete queued security configuration change. Review user access.'); continue; }
      if (entry.method === 'setJSON') {
        const result = await remote.setJSON(...entry.args, entry.id);
        if (!result.modified) {
          const saved = await remote.getWithMetadata(entry.args[0]);
          if (saved?.etag !== entry.id) conflicts++;
        }
      } else {
        const [key, etag] = entry.args;
        const current = await remote.getWithMetadata(key);
        if (current?.etag === etag && current) await remote.delete(key, etag);
        else if (current) conflicts++;
      }
      entries.shift();
      await disk.setJSON(queueKey, entries);
    }
    degraded = false;
    if (conflicts) console.warn('Memory outbox conflicts', conflicts);
  }
  const observed = new Map();
  const unavailable = () => Object.assign(new Error('Shared memory is unavailable.'), { status: 503 });
  const directSecurity = (key, direct, queued) => {
    assertJarvisKey(key);
    return securityKey(key) ? direct() : serial(queued);
  };
  return {
    get degraded() { return degraded; },
    flush: () => serial(async () => {
      try { await replay(); } catch { degraded = true; }
    }),
    getWithMetadata: (key, options) => directSecurity(key, () => remote.getWithMetadata(key, options), async () => {
      try {
        await replay();
        const entry = await remote.getWithMetadata(key, options);
        await disk.setJSON('mirror/' + key, { entry });
        observed.set(key, entry?.etag ?? null);
        return entry;
      } catch {
        degraded = true;
        const mirror = (await disk.getWithMetadata('mirror/' + key))?.data;
        if (!mirror) throw unavailable();
        observed.set(key, mirror.entry?.etag ?? null);
        return mirror.entry;
      }
    }),
    setJSON: (key, value, condition = {}) => directSecurity(key, () => remote.setJSON(key, value, condition), async () => {
      const id = randomUUID();
      try {
        await replay();
        const result = await remote.setJSON(key, value, condition, id);
        if (result.modified) {
          await disk.setJSON('mirror/' + key, { entry: { data: value, etag: id } });
          observed.set(key, id);
        }
        return result;
      } catch {
        degraded = true;
        const entries = await queue();
        const match = observed.get(key);
        const safeCondition = condition.onlyIfMatch || condition.onlyIfNew ? condition
          : match ? { onlyIfMatch: match } : { onlyIfNew: true };
        entries.push({ id, method: 'setJSON', args: [key, value, safeCondition] });
        await disk.setJSON(queueKey, entries);
        observed.set(key, id);
        console.warn('Memory outbox queued', entries.length);
        // A queued conditional write is never reported as a successful claim.
        throw unavailable();
      }
    }),
    delete: key => directSecurity(key, () => remote.delete(key), async () => {
      try {
        await replay();
        await remote.delete(key);
        await disk.setJSON('mirror/' + key, { entry: null });
        observed.set(key, null);
      } catch {
        degraded = true;
        const etag = observed.get(key) ?? (await disk.getWithMetadata('mirror/' + key))?.data?.entry?.etag;
        const entries = await queue();
        entries.push({ method: 'delete', args: [key, etag || null] });
        await disk.setJSON(queueKey, entries);
        console.warn('Memory outbox queued', entries.length);
        throw unavailable();
      }
    }),
  };
}
