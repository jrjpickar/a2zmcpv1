// One-time move of chat history to universal user IDs. Idempotent.
// Copies the main agent's chats from each legacy namespace (HighLevel ID, "dashboard:<HighLevel ID>",
// "slack:<Slack ID>") into the user's uid namespace. Copies first, verifies, and never deletes during a run.
// Old keys stay in place. cleanup() removes them only when the migration marker is at least 30 days old
// and the copy still verifies. Email data is never read or written here.
import { createHash } from 'node:crypto';
import { update } from './jarvis-memory.mjs';

const DAY = 86400000;
const ns = identity => 'users/' + createHash('sha256').update(identity).digest('hex') + '/';
const indexKey = identity => ns(identity) + 'index/main';
const threadKey = (identity, id) => ns(identity) + 'thread/main/' + id;
const read = async (store, key) => (await store.getWithMetadata(key, { type: 'json' }))?.data ?? null;

export const legacyIdentities = user => [...new Set([
  user.ghlUserId, user.ghlUserId && 'dashboard:' + user.ghlUserId, user.slackUserId && 'slack:' + user.slackUserId,
].filter(Boolean))];

async function sourceThreads(store, user) {
  const sources = [];
  for (const identity of legacyIdentities(user)) {
    const index = await read(store, indexKey(identity));
    if (index?.threads?.length) sources.push({ identity, threads: index.threads });
  }
  return sources;
}

async function verify(store, user, sources) {
  const target = new Set(((await read(store, indexKey(user.uid)))?.threads || []).map(entry => entry.id));
  let missing = 0;
  for (const { threads } of sources) {
    for (const entry of threads) {
      if (!target.has(entry.id) || !(await read(store, threadKey(user.uid, entry.id)))) missing++;
    }
  }
  return missing;
}

// Returns one row per user: { uid, sources, threads, copied, missing }. No IDs other than the uid are returned.
export async function migrateUsers(store, users, { apply = false, now = Date.now() } = {}) {
  const report = [];
  for (const user of users.filter(entry => entry.active)) {
    const sources = await sourceThreads(store, user);
    const threads = sources.reduce((sum, source) => sum + source.threads.length, 0);
    let copied = 0;
    if (apply && threads) {
      for (const { identity, threads: entries } of sources) {
        for (const entry of entries) {
          const thread = await read(store, threadKey(identity, entry.id));
          if (!thread) continue;
          const saved = await store.setJSON(threadKey(user.uid, entry.id), thread, { onlyIfNew: true });
          if (saved?.modified) copied++;
        }
      }
      await update(store, indexKey(user.uid), () => ({ threads: [] }), index => {
        const have = new Set(index.threads.map(entry => entry.id));
        const added = sources.flatMap(source => source.threads).filter(entry => !have.has(entry.id) && have.add(entry.id));
        if (!added.length) return false;
        index.threads.push(...added);
        index.threads.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      });
    }
    const missing = apply ? await verify(store, user, sources) : null;
    if (apply && threads && missing === 0) {
      await update(store, 'migrations/users/' + user.uid, () => ({}), marker => {
        if (marker.at) return false;
        marker.at = new Date(now).toISOString();
        marker.sources = sources.length;
        marker.threads = threads;
      });
    }
    report.push({ uid: user.uid, sources: sources.length, threads, copied, missing });
  }
  return report;
}

// Deletes legacy chat keys for users whose migration marker is 30 days old or more and whose copy still verifies.
export async function cleanupUsers(store, users, { now = Date.now(), days = 30 } = {}) {
  const report = [];
  for (const user of users.filter(entry => entry.active)) {
    const marker = await read(store, 'migrations/users/' + user.uid);
    const age = marker?.at ? now - Date.parse(marker.at) : -1;
    if (age < days * DAY) { report.push({ uid: user.uid, deleted: 0, skipped: marker?.at ? 'too-recent' : 'not-migrated' }); continue; }
    const sources = await sourceThreads(store, user);
    if (await verify(store, user, sources)) { report.push({ uid: user.uid, deleted: 0, skipped: 'verify-failed' }); continue; }
    let deleted = 0;
    for (const { identity, threads } of sources) {
      for (const entry of threads) { await store.delete(threadKey(identity, entry.id)); deleted++; }
      await store.delete(indexKey(identity));
    }
    report.push({ uid: user.uid, deleted, skipped: null });
  }
  return report;
}
