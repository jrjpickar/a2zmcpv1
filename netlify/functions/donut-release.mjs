// Donut release files. The key goes in "Authorization: Bearer", never in the address.
//   GET  ?platform&build&part=N   one part of a published file (owner key or a person's own a2z_ key)
//   GET                           the release list (owner key)
//   PUT  ?sha256&part=N&partSha256   upload one part (owner key; refused once the file is published)
//   POST { action: 'publish', payload, signature } or { action: 'withdraw', platform, build } (owner key)
// scripts/donut-release.mjs is the client for the owner actions.
import { createHash } from 'node:crypto';
import { ExposedError, json } from './lib/http.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { keyAuth } from './lib/user-keys.mjs';
import { admit } from './lib/mcp-runtime.mjs';
import { guessingBlocked, wrongKey } from './lib/auth-limit.mjs';
import { bearer, scopesFor } from './mcp.mjs';
import { listReleases, PART_SIZE, PLATFORMS, publishRelease, putPart, readPart, releaseFiles, updateAccess, withdrawRelease } from './lib/donut-release.mjs';

const HASH = /^[a-f0-9]{64}$/;
const whole = value => (/^\d{1,9}$/.test(value ?? '') ? Number(value) : -1);

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), files } = {}) => {
  if (guessingBlocked(request)) return json({ error: 'Too many wrong keys. Try again in a minute.' }, 429, { 'Retry-After': '60' });
  const auth = scopesFor(request, env) || await keyAuth(request, { env, openStore });
  if (!auth) wrongKey(request, bearer(request));
  if (!auth || !updateAccess(auth.user)) return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
  const query = new URL(request.url).searchParams;
  const download = request.method === 'GET' && query.has('part');
  if (!download && auth.scopes.owner !== true) return json({ error: 'Owner key required.' }, 403);
  // Its own allowance, so a download does not use up the person's MCP calls.
  const release = admit('donut-release:' + auth.scopes.caller, env);
  if (!release) return json({ error: 'Too many requests' }, 429, { 'Retry-After': '5' });
  try {
    const store = await openStore();
    const parts = () => files || releaseFiles(env);
    if (download) {
      const platform = query.get('platform'), build = whole(query.get('build')), part = whole(query.get('part'));
      const bytes = PLATFORMS.includes(platform) && build > 0 && part >= 0 ? await readPart(store, parts(), { platform, build, part }) : null;
      if (!bytes) return json({ error: 'That release part does not exist.' }, 404);
      return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length), 'Cache-Control': 'private, no-store' } });
    }
    if (request.method === 'GET') return json({ releases: (await listReleases(store)).map(({ payload, signature, ...item }) => item) });
    if (request.method === 'PUT') {
      const sha256 = query.get('sha256') || '', part = whole(query.get('part'));
      const bytes = Buffer.from(await request.arrayBuffer());
      if (!HASH.test(sha256) || part < 0 || part > 999 || !bytes.length || bytes.length > PART_SIZE) throw new RangeError('Part data is not valid.');
      if (createHash('sha256').update(bytes).digest('hex') !== query.get('partSha256')) throw new RangeError('The part was damaged on the way. Send it again.');
      await putPart(store, parts(), { sha256, part, bytes });
      return json({ ok: true });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, PUT, POST' });
    const body = await request.json().catch(() => null);
    if (body?.action === 'publish') {
      const r = await publishRelease(store, parts(), body);
      return json({ published: { platform: r.platform, channel: r.channel, version: r.version, build: r.build } });
    }
    if (body?.action === 'withdraw') {
      await withdrawRelease(store, body);
      return json({ withdrawn: { platform: body.platform, build: body.build } });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    console.error('Donut release request failed:', error.message);
    return json({ error: error instanceof ExposedError ? error.message : 'Release data is unavailable. Try again later.' }, 503);
  } finally { release(); }
};
export const config = { path: '/api/donut/release', rateLimit: { windowLimit: 240, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
