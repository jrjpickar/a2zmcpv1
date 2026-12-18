// Import the user directory from HighLevel (GHL). Preview is read only. Apply adds only people who are new.
// Existing records are written back unchanged: no overwrite, no delete, no role change, admin untouched.
// Email is out of scope (see users.mjs), so the GHL email is never read here. Logs carry counts and uids only.
import { ExposedError } from './http.mjs';
import { fail, fetchGhlUsers } from './ops-read.mjs';
import { saveBehavior } from './behavior.mjs';
import { clearUsersCache, loadDirectory, newUid } from './users.mjs';

export const IMPORT_ROLES = Object.freeze([]); // least privileged: no role, no deskAdmin. An admin grants more by hand.

// Returns { users: [{ ghlUserId, name, status: 'new' | 'linked' | 'deactivated', linked }], counts }.
// Throws ExposedError when GHL fails or returns no users. An empty answer is an error, never "zero users".
export async function previewImport(env, directory, { fetchImpl = fetch } = {}) {
  let rows;
  try { rows = await fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(15000), { includeDeleted: true }); }
  catch (error) {
    const exposed = fail('GHL users', error, 'users.readonly');
    if (/Upstream HTTP 429/.test(error?.message || '')) exposed.status = 429;
    throw exposed;
  }
  if (!rows.length) throw new ExposedError('GHL users is unavailable: it returned no users. The directory was not changed.');
  const known = new Set(directory.users.map(user => user.ghlUserId).filter(Boolean));
  const users = rows.map(row => {
    const linked = known.has(row.ghlUserId);
    return { ghlUserId: row.ghlUserId, name: row.display || null, linked, status: row.deleted ? 'deactivated' : linked ? 'linked' : 'new' };
  });
  const counts = { total: users.length };
  for (const status of ['new', 'linked', 'deactivated']) counts[status] = users.filter(user => user.status === status).length;
  return { users, counts };
}

// Re-reads GHL, then saves one new config:users version that holds every existing record plus the new people.
// Nothing is saved when GHL fails or when nobody is new (so a second run changes nothing).
export async function applyImport({ env, openStore, store, by, fetchImpl = fetch }) {
  clearUsersCache();
  const directory = await loadDirectory({ env, openStore });
  const preview = await previewImport(env, directory, { fetchImpl });
  const fresh = preview.users.filter(user => user.status === 'new');
  const taken = new Set(directory.users.map(user => user.uid));
  const added = fresh.map(user => {
    let uid = newUid();
    while (taken.has(uid)) uid = newUid();
    taken.add(uid);
    const name = (user.name || 'GHL user ' + user.ghlUserId.slice(-6)).slice(0, 80);
    return { uid, name, ghlUserId: user.ghlUserId, slackUserId: null, deskAdmin: false, roles: [...IMPORT_ROLES], active: true };
  });
  if (added.length) {
    const value = Object.fromEntries([...directory.users, ...added].map(({ uid, ...rest }) => [uid, rest]));
    await saveBehavior(store, 'users', value, undefined, env, by);
    console.log('users-import applied added=' + added.length + ' uids=' + added.map(user => user.uid).join(','));
  } else console.log('users-import applied added=0');
  return { added: added.map(({ uid, name, ghlUserId }) => ({ uid, name, ghlUserId })), counts: preview.counts, unchanged: !added.length };
}
