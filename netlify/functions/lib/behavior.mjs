import { update } from './jarvis-memory.mjs';
import { clearUsersCache, parseUsers, initialUsers } from './users.mjs';

export const configKeys = ['prompts', 'routing', 'agents', 'flags', 'users'];
const cache = new WeakMap();
const empty = () => ({ version: 0, versions: [] });

export async function readBehavior(store, now = Date.now(), scope = store) {
  if (!store) return {};
  const previous = cache.get(scope);
  if (previous?.until > now) return previous.value;
  const value = Object.fromEntries(await Promise.all(configKeys.filter(key => key !== 'users').map(async key => {
    const entry = await store.getWithMetadata('config:' + key);
    return [key, entry?.data?.versions[0]?.value];
  })));
  cache.set(scope, { until: now + 60000, value });
  return value;
}

export async function behaviorHistory(store, key) {
  if (!configKeys.includes(key)) throw new RangeError('Unknown configuration key.');
  return (await store.getWithMetadata('config:' + key))?.data || empty();
}

// by: who made the change (a uid, ghl:<id> or shared-key), recorded on the version. expectedVersion: optimistic concurrency for the editor.
export async function saveBehavior(store, key, value, rollback, scope = store, by = null, expectedVersion) {
  if (!configKeys.includes(key)) throw new RangeError('Unknown configuration key.');
  const { data } = await update(store, 'config:' + key, empty, state => {
    if (expectedVersion !== undefined && state.version !== expectedVersion) throw Object.assign(new Error('Configuration changed. Reload and retry.'), { status: 409 });
    if (rollback !== undefined) {
      if (key === 'users') throw new RangeError('Change user access directly. User credentials cannot be restored from history.');
      const old = state.versions.find(entry => entry.version === rollback);
      if (!old) throw new RangeError('Unknown configuration version.');
      value = old.value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > (key === 'users' ? 60000 : 12000)) {
      throw new RangeError('Configuration is too large or is not a JSON object.');
    }
    if (key === 'users') {
      const next = parseUsers(value);
      // Never save a directory nobody can administer.
      if (next.length && !next.some(user => user.active && user.roles.includes('admin'))) throw new RangeError('Keep at least one active user with the admin role.');
      const stored = state.versions[0]?.value ? parseUsers(state.versions[0].value) : undefined;
      const previous = state.managed ? stored || [] : initialUsers(scope, stored);
      const wasManaged = state.managed === true;
      state.managed = true;
      // Before the first managed save, legacy allowlist people the caller did not send (for example a HighLevel import)
      // are carried over unchanged, so the cutover never silently drops someone's access record.
      if (!wasManaged) for (const user of previous) {
        if (!next.some(item => item.uid === user.uid || (user.ghlUserId && item.ghlUserId === user.ghlUserId) || (user.slackUserId && item.slackUserId === user.slackUserId))) next.push(user);
      }
      // Preserve identities and history. Offboard by setting active to false.
      if (wasManaged && previous.some(user => !next.some(item => item.uid === user.uid))) throw new RangeError('Offboard users instead of deleting their records.');
      value = Object.fromEntries(next.map(({ uid, ...user }) => {
        const old = previous.find(person => person.uid === uid);
        const changed = !wasManaged || !old || old.active !== user.active || old.slackUserId !== user.slackUserId || old.ghlUserId !== user.ghlUserId ||
          old.deskAdmin !== user.deskAdmin || old.accessManaged !== user.accessManaged || JSON.stringify(old.roles) !== JSON.stringify(user.roles);
        user.accessRevokedAt = changed ? Math.max(Date.now(), (old?.accessRevokedAt || 0) + 1) : old.accessRevokedAt || 0;
        // Offboarding time. Person keys made before it stay dead after reactivation; ordinary edits do not touch keys.
        delete user.deactivatedAt;
        const deactivatedAt = !user.active && old?.active !== false ? Date.now() : old?.deactivatedAt;
        if (deactivatedAt) user.deactivatedAt = deactivatedAt;
        return [uid, user];
      }));
    }
    else for (const [name, setting] of Object.entries(value)) {
      const valid = key === 'flags' ? typeof setting === 'boolean'
        : key === 'prompts' ? typeof setting === 'string'
        : key === 'routing' ? typeof setting === 'string'
        : setting && typeof setting === 'object' && typeof setting.name === 'string'
          && (setting.model === undefined || typeof setting.model === 'string')
          && ['tools', 'triggers'].every(field => setting[field] === undefined ||
            (Array.isArray(setting[field]) && setting[field].every(item => typeof item === 'string')));
      if (!/^[\w -]{1,80}$/.test(name) || !valid) throw new RangeError('Invalid setting for ' + key + '.');
    }
    state.version++;
    state.versions.unshift({ version: state.version, at: new Date().toISOString(), value, ...(by ? { by } : {}) });
    state.versions.length = Math.min(20, state.versions.length);
  });
  cache.delete(scope);
  if (key === 'users') clearUsersCache();
  return data;
}
