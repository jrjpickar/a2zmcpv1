import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { sealedStore } from '../data-seal.mjs';
import { marketplaceIdentity } from '../dashboard-auth.mjs';
import { slackOn } from '../users.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const nonce = () => randomBytes(32).toString('base64url');
export const issueKey = /^[\w-]{43}$/;
export const fault = (status, message) => Object.assign(new Error(message), { status });
export const limit = (env, name, fallback, ceiling) => {
  const value = Number(env[name]);
  return Number.isInteger(value) && value > 0 ? Math.min(value, ceiling) : fallback;
};
export const safeEqual = (a, b) => a.length === b.length && timingSafeEqual(a, b);

// Existing deployment's private Tailscale Serve ingress. Older public VOICE_ORIGIN values migrate here.
export const defaultCallOrigin = 'https://a2z-mcp.tail24a93f.ts.net';
export function origin(env) {
  const url = new URL(env.VOICE_ORIGIN || defaultCallOrigin);
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.href !== url.origin + '/' || !(url.protocol === 'https:' || loopback)) throw new Error('Invalid VOICE_ORIGIN');
  if (loopback || url.hostname.endsWith('.ts.net')) return url.origin;
  if (['a2zmcpv1.netlify.app', 'a2zmcp.netlify.app'].includes(url.hostname) || url.hostname.endsWith('.trycloudflare.com')) return defaultCallOrigin;
  throw new Error('VOICE_ORIGIN must be private Tailscale HTTPS');
}

// slackId is "TEAM:USER". When the user directory has people (or is managed) it is the only source of Slack-to-person links:
// VOICE_SLACK_LINKS is then ignored, so deactivating or unlinking a person in the directory ends their voice access.
// With an empty, unmanaged directory (not yet rolled out) the old VOICE_SLACK_LINKS map still applies.
// VOICE_SLACK_TEAM_ID pins the Slack workspace; without it, a team seen in VOICE_SLACK_LINKS is required when any are listed.
export function linkedIdentity(env, slackId, directory = null) {
  const match = /^T[A-Z0-9]+:([UW][A-Z0-9]{2,20})$/.exec(slackId || '');
  if (!match || (env.VOICE_SLACK_TEAM_ID && !slackId.startsWith(env.VOICE_SLACK_TEAM_ID + ':'))) return null;
  const links = JSON.parse(env.VOICE_SLACK_LINKS || '{}');
  const teams = new Set(Object.keys(links).map(key => key.split(':')[0]));
  if (!env.VOICE_SLACK_TEAM_ID && teams.size && !teams.has(slackId.split(':')[0])) return null;
  const known = directory?.knownSlack(match[1]);
  const userId = known ? (slackOn(known) ? known.ghlUserId : null)
    : directory && (!directory.empty || directory.managed) ? null
    : Object.hasOwn(links, slackId) ? links[slackId] : null;
  return marketplaceIdentity({ userId, companyId: env.GHL_MARKETPLACE_COMPANY_ID, activeLocation: env.GHL_LOCATION_ID }, env, directory);
}

export function signLaunch(env, payload) {
  return createHmac('sha256', env.SLACK_SIGNING_SECRET).update('a2z-voice-launch-v1.' + payload).digest();
}

// A call link for a person signed in through HighLevel, for frames where the microphone is blocked. Its own secret and label.
export function signFrameLaunch(env, payload) {
  return createHmac('sha256', env.GHL_SESSION_SECRET).update('a2z-voice-frame-launch-v1.' + payload).digest();
}

export function signDashboardLaunch(env, payload, owner = false) {
  return createHmac('sha256', owner ? env.DONUT_KEY : env.DASHBOARD_KEY).update('a2z-voice-dashboard-launch-v1.' + payload).digest();
}

export function memoryStore() {
  const entries = new Map();
  let sweepAfter = 0;
  function current(key, now) {
    const record = entries.get(key);
    if (record && record.expires <= now) {
      entries.delete(key);
      return null;
    }
    return record ?? null;
  }
  return {
    async getWithMetadata(key) {
      const record = current(key, Date.now());
      return record ? { data: structuredClone(record.data), etag: record.etag } : null;
    },
    async setJSON(key, data, options) {
      const now = Date.now();
      if (now >= sweepAfter) {
        for (const id of entries.keys()) current(id, now);
        sweepAfter = now + 60000;
      }
      const old = current(key, now);
      if (options.onlyIfNew ? old : old?.etag !== options.onlyIfMatch) return { modified: false };
      if (!old && entries.size >= 4096) throw fault(503, 'Voice storage is busy. Try again.');
      const expires = key.startsWith('session/') ? data.expires : now + (key.startsWith('quota/') ? 2 * 86400000 : 120000);
      entries.set(key, { data: structuredClone(data), etag: nonce(), expires });
      return { modified: true };
    },
  };
}
let local;
export function stateStore(env) {
  if (env.VOICE_LOCAL_MEMORY === '1' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin(env))) {
    return local ||= memoryStore();
  }
  // Every write here is conditional on a read of the same record, so the extra key check is not needed on a call.
  return sealedStore(getStore({ name: 'a2z-voice', consistency: 'strong' }), { store: 'a2z-voice', env, check: false });
}

// Optimistic update. Many people starting calls at once all write the same daily quota record, so a lost race
// waits a short random time before retrying. Bounded: 24 tries, at most about 1.5 s of waiting in total.
export async function update(store, key, mutate) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const old = await store.getWithMetadata(key, { type: 'json' });
    const value = mutate(old?.data);
    if ((await store.setJSON(key, value, old ? { onlyIfMatch: old.etag } : { onlyIfNew: true })).modified) return value;
    await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(120, 5 + attempt * 8)));
  }
  throw fault(503, 'Voice storage is busy. Try again.');
}

// Counts one call or one question against today's shared limit. When the limit is reached, each saved backup Groq key adds the same
// amount again, so the day always has a hard end. Returns true when the main allowance is used up and the backup keys should answer.
export async function charge(store, env, kind, countBackups = async () => 0) {
  const isTurn = kind === 'turn';
  const normal = isTurn ? limit(env, 'VOICE_DAILY_TURNS', 100, 10000) : limit(env, 'VOICE_DAILY_SESSIONS', 50, 2000);
  const key = 'quota/' + new Date().toISOString().slice(0, 10) + '/' + kind;
  const add = maximum => update(store, key, (count = 0) => {
    if (count >= maximum) throw Object.assign(fault(429, 'Daily voice usage limit reached.'), { dailyLimit: true });
    return count + 1;
  });
  try { await add(normal); return false; }
  catch (error) {
    const backups = error.dailyLimit ? await countBackups() : 0;
    if (!backups) throw error;
    await add(normal * (1 + backups));
    return true;
  }
}
