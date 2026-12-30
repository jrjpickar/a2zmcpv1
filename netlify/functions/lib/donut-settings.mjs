// One person's Donut look, voice and reply settings, so they follow that person to another computer.
// The person comes from the key, never from an argument. Permissions, folders, passphrases and keys are refused: each computer keeps its own.
import { ExposedError } from './http.mjs';
import { update } from './jarvis-memory.mjs';

const MAX = 8192;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Donut checks the inside of look and voice again before it uses them.
const FIELDS = { look: plain, voice: plain, readReplies: value => typeof value === 'boolean', bargeIn: value => typeof value === 'boolean',
  followUpSeconds: value => [0, 15, 30, 60].includes(value), slackFilter: value => typeof value === 'string' && value.length <= 80 };
const fresh = () => ({ settings: null, at: 0 });

export function createDonutSettings({ store, personId, now = Date.now }) {
  const key = () => {
    if (!personId) throw new ExposedError('This key does not name a person, so it has no settings of its own. Use your own key.');
    return 'donut-settings/' + encodeURIComponent(personId);
  };
  const shown = data => ({ settings: data?.settings || null, at: data?.at || 0 });
  return {
    async get() { return shown((await store.getWithMetadata(key()))?.data); },
    /** The newest change wins. An older one is ignored, and the answer is what is kept. */
    async save({ settings, at }) {
      const where = key();
      if (!plain(settings) || JSON.stringify(settings).length > MAX) throw new RangeError('settings is not valid.');
      for (const [name, value] of Object.entries(settings)) if (!Object.hasOwn(FIELDS, name) || !FIELDS[name](value)) throw new RangeError('That setting cannot be kept here.');
      if (!Number.isSafeInteger(at) || at <= 0) throw new RangeError('at is not valid.');
      const when = Math.min(at, now()); // a computer with a fast clock cannot win for ever
      const { data } = await update(store, where, fresh, kept => { if (when <= kept.at) return false; Object.assign(kept, { settings, at: when }); });
      return shown(data);
    },
  };
}
