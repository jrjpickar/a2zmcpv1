// The voice computers. The main one is VOICE_TTS_URL (admin link) or VOICE_TAILNET_URL (HighLevel). Backups are lists in the same order as their keys.
// Each computer has its own key or secret, so one can be removed without touching the others.
import { createVoiceSwitch } from '../../../../public/voice-switch.mjs';

export const TAILNET_URL = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/;
const MAX_BACKUPS = 4;
const list = value => String(value || '').split(',').map(part => part.trim());

/** Backups with a private address and a long enough key. A bad pair is left out; it never stops the others. */
function backups(urls, keys, main) {
  const secrets = list(keys), seen = new Set([main]), found = [];
  for (const [i, url] of list(urls).entries()) {
    if (!TAILNET_URL.test(url) || (secrets[i] || '').length < 32 || seen.has(url)) continue;
    seen.add(url);
    found.push({ url, key: secrets[i], tailnet: true });
  }
  return found.slice(0, MAX_BACKUPS);
}

export const speechHosts = env => (env.VOICE_TTS_URL ? [{ url: env.VOICE_TTS_URL, key: env.VOICE_TTS_KEY }, ...backups(env.VOICE_TTS_BACKUP_URLS, env.VOICE_TTS_BACKUP_KEYS, env.VOICE_TTS_URL)] : []);
export const pageHosts = env => (TAILNET_URL.test(env.VOICE_TAILNET_URL || '') && (env.VOICE_TAILNET_SECRET || '').length >= 32
  ? [{ url: env.VOICE_TAILNET_URL, key: env.VOICE_TAILNET_SECRET }, ...backups(env.VOICE_TAILNET_BACKUP_URLS, env.VOICE_TAILNET_BACKUP_SECRETS, env.VOICE_TAILNET_URL)] : []);

const switches = new WeakMap(); // env -> one switch, so every turn shares what was learned
export function speechSwitch(env) {
  if (!switches.has(env)) {
    const hosts = new Map(speechHosts(env).map(host => [host.url, host]));
    switches.set(env, { hosts, ...createVoiceSwitch([...hosts.keys()]) });
  }
  return switches.get(env);
}

// The app container has no Tailscale names, so ask Tailscale's own resolver. Only a Tailscale address is accepted.
const isTailnet = address => { const [a, b] = address.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };
let resolver;
async function tailnetAddress(host) {
  if (!resolver) {
    const { Resolver } = await import('node:dns/promises');
    resolver = new Resolver({ timeout: 1500, tries: 2 });
    resolver.setServers(['100.100.100.100']);
  }
  const address = (await resolver.resolve4(host)).find(isTailnet);
  if (!address) throw Object.assign(new Error('No Tailscale address.'), { code: 'ENOTFOUND' });
  return address;
}

let agent;
/** POST to a voice computer over Tailscale. HTTPS checks its certificate. Redirects are not followed. */
export async function requestTailnetSpeech(url, options, { address = tailnetAddress } = {}) {
  if (!TAILNET_URL.test(url) || typeof options.body !== 'string') throw new Error('Invalid voice computer.');
  const [{ request, Agent }, { Readable }] = await Promise.all([import('node:https'), import('node:stream')]);
  const host = new URL(url).hostname, ip = await address(host);
  agent ??= new Agent({ keepAlive: true, maxSockets: 4 });
  return new Promise((resolve, reject) => {
    const lookup = (name, opts, done) => (opts.all ? done(null, [{ address: ip, family: 4 }]) : done(null, ip, 4));
    const req = request({ host, port: 443, path: '/', method: 'POST', servername: host, agent, lookup, headers: { ...options.headers, 'Content-Length': Buffer.byteLength(options.body) }, signal: options.signal }, response => {
      try { resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers })); }
      catch (error) { response.destroy(); reject(error); }
    });
    req.once('error', reject);
    req.end(options.body);
  });
}
