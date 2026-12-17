import { update } from './jarvis-memory.mjs';
import { clearUsersCache, parseUsers } from './users.mjs';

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

export async function saveBehavior(store, key, value, rollback, scope = store, by = null) {
  if (!configKeys.includes(key)) throw new RangeError('Unknown configuration key.');
  const { data } = await update(store, 'config:' + key, empty, state => {
    if (rollback !== undefined) {
      const old = state.versions.find(entry => entry.version === rollback);
      if (!old) throw new RangeError('Unknown configuration version.');
      value = old.value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 12000) {
      throw new RangeError('Enter a JSON object under 12 KB.');
    }
    if (key === 'users') {
      // Universal user IDs: validated by lib/users.mjs. Never save a directory nobody can administer.
      const next = parseUsers(value);
      if (next.length && !next.some(user => user.active && user.roles.includes('admin'))) throw new RangeError('Keep at least one active user with the admin role.');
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
