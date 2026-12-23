// Donut app updates. The server only offers signed releases; it never reaches a user's computer.
// A release is a payload (exact JSON text) signed off this server with Ed25519. Donut holds the public keys, checks the
// signature over the payload text, and trusts nothing else in a reply. So this server, or anyone who gets into it, cannot
// make Donut run its own file. There is one release channel: every release is published as stable and offered to everyone.
// Files are kept in 4 MB parts, which fits Netlify's reply limit and lets a download resume.
import { sign, verify } from 'node:crypto';
import { ExposedError } from './http.mjs';
import { openJarvisStore } from './jarvis-store.mjs';
import { update } from './jarvis-memory.mjs';

export const APP_ID = 'com.localcareprops.donut';
export const PLATFORMS = ['darwin-x64', 'darwin-arm64', 'win32-x64'];
// 'beta' stays readable: old signed releases and old clients still say it. Nothing new can be published as beta.
export const CHANNELS = ['stable', 'beta'];
export const PART_SIZE = 4_000_000;
const MAX_SIZE = 600_000_000, MAX_RELEASES = 200;
const STORE_KEY = 'config:donut-releases';
const BUCKET = 'a2z-donut-releases';
const VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const FIELDS = ['appId', 'build', 'channel', 'keyId', 'minimumVersion', 'notes', 'platform', 'publishedAt', 'schema', 'sha256', 'size', 'version'];

const isBuild = value => Number.isSafeInteger(value) && value > 0 && value < 1e9;
export function compareVersions(a, b) {
  const [x, y] = [a, b].map(value => value.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// ---- signed payload ----------------------------------------------------------------------------------------------------
// The prefix keeps a signature made for anything else from passing as a release.
const signedBytes = payload => Buffer.from('donut-release-v1\n' + payload, 'utf8');
export const signPayload = (payload, privateKey) => sign(null, signedBytes(payload), privateKey).toString('base64');
export function verifyPayload(payload, signature, publicKey) {
  try { return verify(null, signedBytes(payload), publicKey, Buffer.from(signature, 'base64')); } catch { return false; }
}

// Returns the release fields, or throws RangeError with what is wrong.
export function parsePayload(payload) {
  let r;
  try { r = typeof payload === 'string' && payload.length <= 8000 ? JSON.parse(payload) : null; } catch { r = null; }
  const need = (ok, what) => { if (!ok) throw new RangeError('Release data is not valid: ' + what + '.'); };
  need(r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).sort().join() === FIELDS.join(), 'fields');
  need(r.schema === 1, 'schema');
  need(r.appId === APP_ID, 'app ID');
  need(PLATFORMS.includes(r.platform), 'computer type');
  need(CHANNELS.includes(r.channel), 'channel');
  need(typeof r.version === 'string' && VERSION.test(r.version), 'version');
  need(isBuild(r.build), 'build');
  need(typeof r.minimumVersion === 'string' && VERSION.test(r.minimumVersion) && compareVersions(r.minimumVersion, r.version) <= 0, 'minimum version');
  need(typeof r.notes === 'string' && r.notes.trim() && r.notes.length <= 2000, 'notes');
  need(Number.isSafeInteger(r.size) && r.size > 0 && r.size <= MAX_SIZE, 'size');
  need(typeof r.sha256 === 'string' && /^[a-f0-9]{64}$/.test(r.sha256), 'SHA-256');
  need(typeof r.keyId === 'string' && /^[a-f0-9]{16}$/.test(r.keyId), 'key ID');
  need(typeof r.publishedAt === 'string' && Number.isFinite(Date.parse(r.publishedAt)), 'date');
  return r;
}

export const partCount = size => Math.ceil(size / PART_SIZE);
export const partLength = (size, part) => (part < partCount(size) - 1 ? PART_SIZE : size - PART_SIZE * (partCount(size) - 1));
const partPath = (sha256, part) => sha256 + '/' + part;

// ---- file parts: a private Supabase Storage bucket -----------------------------------------------------------------------
// put, get and size by path. get and size return null when the part is not there.
export function releaseFiles(env, fetchImpl = fetch) {
  const base = env.SUPABASE_URL?.trim(), key = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || '').trim();
  if (!base || !key) throw new ExposedError('Donut release storage is not set up on this server.');
  const send = async (method, path, { body, open = '' } = {}) => {
    const response = await fetchImpl(new URL('/storage/v1/object/' + open + BUCKET + '/' + path, base), { method, body, redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { apikey: key, authorization: 'Bearer ' + key, ...(body && { 'content-type': 'application/octet-stream', 'x-upsert': 'true' }) } });
    if (response.ok) return response;
    await response.body?.cancel();
    if (method !== 'POST' && [400, 404].includes(response.status)) return null; // Storage answers 400 for a missing object
    throw new Error('Release storage HTTP ' + response.status);
  };
  return {
    async put(path, bytes) { await send('POST', path, { body: bytes }); },
    async get(path) { const r = await send('GET', path, { open: 'authenticated/' }); return r && Buffer.from(await r.arrayBuffer()); },
    async size(path) { const r = await send('HEAD', path, { open: 'authenticated/' }); return r && Number(r.headers.get('content-length')); },
  };
}

// ---- release list ------------------------------------------------------------------------------------------------------
const fresh = () => ({ releases: [] });
const same = (a, b) => a.platform === b.platform && a.build === b.build;

// Every stored entry is parsed again on read, so damaged data is an error and never "up to date".
export async function listReleases(store) {
  const entries = (await store.getWithMetadata(STORE_KEY))?.data?.releases ?? [];
  return entries.map(entry => ({ ...parsePayload(entry.payload), payload: entry.payload, signature: entry.signature, withdrawnAt: entry.withdrawnAt ?? null }));
}

// The newest live release this client can accept. A client that says stable (or nothing) rejects a payload signed as beta, so it is
// never handed one of the old beta releases. A client that says beta accepts both. Every new release is stable, so both get the same one.
export const latestRelease = (releases, { platform, channel }) => releases
  .filter(r => r.platform === platform && !r.withdrawnAt && (r.channel === 'stable' || channel === 'beta'))
  .sort((a, b) => b.build - a.build || (a.channel === 'stable' ? -1 : 1))[0] ?? null;

export async function putPart(store, files, { sha256, part, bytes }) {
  if ((await listReleases(store)).some(r => r.sha256 === sha256)) throw new RangeError('That file is already published and cannot be changed.');
  await files.put(partPath(sha256, part), bytes);
}

export async function publishRelease(store, files, { payload, signature }) {
  const r = parsePayload(payload);
  if (r.channel !== 'stable') throw new RangeError('There is one release channel now. Run prepare again; it signs the release as stable.');
  if (typeof signature !== 'string' || Buffer.from(signature, 'base64').length !== 64) throw new RangeError('The signature is missing.');
  const parts = [...Array(partCount(r.size)).keys()];
  for (let i = 0; i < parts.length; i += 8) {
    const sizes = await Promise.all(parts.slice(i, i + 8).map(part => files.size(partPath(r.sha256, part))));
    sizes.forEach((size, j) => { if (size !== partLength(r.size, i + j)) throw new RangeError('Part ' + (i + j) + ' of the file is missing or incomplete. Upload it again.'); });
  }
  await update(store, STORE_KEY, fresh, state => {
    const all = state.releases.map(entry => ({ ...parsePayload(entry.payload), withdrawnAt: entry.withdrawnAt })).filter(item => item.platform === r.platform);
    const twin = all.filter(item => same(item, r));
    // The one allowed repeat: a file published as beta before there was one channel is published again as stable, unchanged.
    const promoted = twin.length === 1 && twin[0].channel === 'beta' && r.channel === 'stable' && twin[0].sha256 === r.sha256 && twin[0].version === r.version && !twin[0].withdrawnAt;
    if (!promoted) {
      if (all.some(item => item.build >= r.build)) throw new RangeError('Build ' + r.build + ' is not newer than the builds already published for ' + r.platform + '.');
      if (all.some(item => compareVersions(item.version, r.version) > 0)) throw new RangeError('Version ' + r.version + ' is older than a published version.');
    }
    if (state.releases.length >= MAX_RELEASES) throw new RangeError('The release list is full.');
    state.releases.push({ payload, signature });
  });
  return r;
}

export async function withdrawRelease(store, { platform, build }, now = Date.now()) {
  let count = 0;
  await update(store, STORE_KEY, fresh, state => {
    count = 0;
    for (const entry of state.releases) {
      if (!entry.withdrawnAt && same(parsePayload(entry.payload), { platform, build })) { entry.withdrawnAt = new Date(now).toISOString(); count++; }
    }
    if (!count) return false;
  });
  if (!count) throw new RangeError('No published release has that computer type and build.');
}

export async function readPart(store, files, { platform, build, part }) {
  const r = (await listReleases(store)).find(item => same(item, { platform, build }) && !item.withdrawnAt);
  if (!r || part >= partCount(r.size)) return null;
  const bytes = await files.get(partPath(r.sha256, part));
  if (bytes?.length !== partLength(r.size, part)) throw new Error('Stored release part is missing or damaged');
  return bytes;
}

// ---- the MCP tool --------------------------------------------------------------------------------------------------------
// ownerOnly plus granted: the owner key and admin-made person keys. MCP_KEY and MCP_TOKENS name no person, so they do not see it.
export const updateAccess = user => user?.id === 'owner-key' || Boolean(user?.keyId);
export const donutUpdateAction = {
  name: 'donut_update_check',
  description: 'For the Donut app: the newest Donut release for one computer type, with its signature. Read only. It installs nothing. Missing release data is an error, not "up to date".',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: 'object', additionalProperties: false, required: ['version', 'build', 'platform'], properties: {
    version: { type: 'string', maxLength: 20 }, build: { type: 'integer', minimum: 1 },
    platform: { type: 'string', enum: PLATFORMS }, channel: { type: 'string', enum: CHANNELS, description: 'What this Donut can accept. There is one release channel, so both get the same releases.' } } },
  scope: 'owner:admin', risk: 'read', mcp: true, chatOnly: true, ownerOnly: true, enabled: () => true,
  granted: (_env, { user } = {}) => updateAccess(user),
  run: async ({ version, build, platform, channel = 'stable' }, { env, openStore, user }) => {
    if (!updateAccess(user)) throw new ExposedError('Donut updates need your own Donut key.');
    if (!VERSION.test(version) || !isBuild(build)) throw new RangeError('version or build is not valid.');
    let releases;
    try { releases = await listReleases(await (openStore || (() => openJarvisStore(env)))()); }
    catch { throw new ExposedError('Donut release data could not be read. Try again later.'); }
    const latest = latestRelease(releases, { platform, channel });
    if (!latest) throw new ExposedError('No Donut release is published for ' + platform + '.');
    const { payload, signature, withdrawnAt: _, ...release } = latest;
    return { updateAvailable: latest.build > build, belowMinimum: compareVersions(version, latest.minimumVersion) < 0,
      currentWithdrawn: releases.some(r => same(r, { platform, build }) && r.withdrawnAt), latest: release,
      payload, signature, partSize: PART_SIZE, parts: partCount(latest.size) };
  },
};
