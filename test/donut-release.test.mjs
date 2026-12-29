// Donut updates: the check tool, the download route and the release script. Sample keys, people and files only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mcp from '../netlify/functions/mcp.mjs';
import route from '../netlify/functions/donut-release.mjs';
import { APP_ID, PART_SIZE, latestRelease, parsePayload, releaseFiles, verifyPayload } from '../netlify/functions/lib/donut-release.mjs';
import { memoryAdapter } from '../netlify/functions/lib/jarvis-memory.mjs';
import { clearUsersCache } from '../netlify/functions/lib/users.mjs';
import { createKey, revokeKey } from '../netlify/functions/lib/user-keys.mjs';
import { client, keygen, prepare, preview, publish } from '../scripts/donut-release.mjs';

const OWNER = 'c0ffee00'.repeat(4), MAIN = 'main-mcp-key-at-least-sixteen', TOKEN = 'named-token-0123456789';
const PASSWORD = 'sample-password-only';
const base = 'https://ops.test';
const people = active => JSON.stringify([
  { uid: 'u_aaaaaaaaaa', name: 'Owner (sample)', ghlUserId: 'g-owner', slackUserId: null, deskAdmin: true, roles: ['admin'], active: true },
  { uid: 'u_bbbbbbbbbb', name: 'Dana (sample)', ghlUserId: null, slackUserId: null, deskAdmin: false, roles: [], active }]);

async function rig() {
  clearUsersCache();
  const root = mkdtempSync(join(tmpdir(), 'a2z-donut-'));
  const store = memoryAdapter(), parts = new Map();
  const files = { async put(path, bytes) { parts.set(path, Buffer.from(bytes)); }, async get(path) { return parts.get(path) ?? null; }, async size(path) { return parts.get(path)?.length ?? null; } };
  const env = { MCP_KEY: MAIN, DONUT_KEY: OWNER, DATA_MODE: 'sample', ESTIMATING_DASHBOARD_USER_ID: 'g-owner', A2Z_USERS: people(true), MCP_RATE_PER_MINUTE: '9999',
    MCP_TOKENS: JSON.stringify([{ name: 'reports', sha256: createHash('sha256').update(TOKEN).digest('hex'), role: 'admin' }]) };
  const openStore = async () => store;
  const directory = { userByUid: uid => ({ uid, active: true }), byUid: uid => ({ uid, active: true }) };
  const dana = await createKey(store, { uid: 'u_bbbbbbbbbb', roles: ['viewer'] }, { directory });
  const rpc = async (key, method, params) => {
    const r = await mcp(new Request(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), { env, openStore, audit() {} });
    return { status: r.status, ...(await r.json()) };
  };
  const check = async (key, args = {}) => (await rpc(key, 'tools/call', { name: 'donut_update_check', arguments: { version: '0.2.0', build: 1, platform: 'darwin-x64', ...args } }));
  const server = (url, init) => route(new Request(url, init), { env, openStore, files });
  const get = (key, query) => server(base + '/api/donut/release?' + new URLSearchParams(query), { headers: key ? { Authorization: 'Bearer ' + key } : {} });
  const owner = client(base, OWNER, server);

  const keyFile = join(root, 'signing.pem'), made = keygen(keyFile, PASSWORD);
  // A small file that still needs two parts.
  const zip = (name, { version, build, appId = APP_ID, platform = 'darwin-x64', bytes = PART_SIZE + 1000 }) => {
    const dir = join(root, name), app = join(dir, 'Donut.app/Contents'); mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'Info.plist'), `<plist><dict><key>CFBundleIdentifier</key><string>${appId}</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleVersion</key><string>${build}</string></dict></plist>`);
    writeFileSync(join(dir, 'donut-build.json'), JSON.stringify({ appId, version, build }));
    writeFileSync(join(app, 'blob'), randomBytes(bytes));
    execFileSync('zip', ['-qr0', '../' + name + '.zip', '.'], { cwd: dir });
    return { file: join(root, name + '.zip'), version, build, platform };
  };
  const ready = (z, over = {}) => prepare(z.file, { key: keyFile, password: PASSWORD, platform: z.platform, version: z.version, build: z.build, notes: 'Sample notes', minimum: '0.2.0', ...over });
  const ship = (z, over) => publish(ready(z, over), owner, () => {});
  return { root, store, parts, env, dana, rpc, check, get, owner, keyFile, made, zip, ready, ship };
}

test('a person and the owner see an update; no other key does', async () => {
  const t = await rig();
  await t.ship(t.zip('a', { version: '0.3.0', build: 2 }));
  for (const key of [t.dana.key, OWNER]) {
    const { structuredContent: data } = (await t.check(key)).result;
    assert.equal(data.updateAvailable, true); assert.equal(data.belowMinimum, false);
    assert.deepEqual([data.latest.version, data.latest.build, data.latest.minimumVersion, data.latest.notes, data.parts], ['0.3.0', 2, '0.2.0', 'Sample notes', 2]);
    const publicKey = createPublicKey({ key: Buffer.from(t.made.publicKey, 'base64'), type: 'spki', format: 'der' });
    assert.equal(verifyPayload(data.payload, data.signature, publicKey), true);
    assert.equal(verifyPayload(data.payload.replace('0.3.0', '0.4.0'), data.signature, publicKey), false);
    assert.doesNotMatch(JSON.stringify(data), /https?:/, 'the reply holds no web address');
  }
  assert.equal((await t.check(t.dana.key, { version: '0.3.0', build: 2 })).result.structuredContent.updateAvailable, false);
  assert.equal((await t.check(t.dana.key, { version: '0.1.0', build: 1 })).result.structuredContent.belowMinimum, true);
  for (const key of [MAIN, TOKEN]) {
    assert.equal((await t.check(key)).error.message, 'Unknown tool');
    assert.ok(!(await t.rpc(key, 'tools/list')).result.tools.some(tool => tool.name === 'donut_update_check'));
    assert.equal((await t.get(key, { platform: 'darwin-x64', build: 2, part: 0 })).status, 401);
  }
});

test('missing, damaged or wrong-computer release data is an error, never "up to date"', async () => {
  const t = await rig();
  const none = (await t.check(t.dana.key)).result;
  assert.equal(none.isError, true); assert.match(none.content[0].text, /No Donut release is published for darwin-x64/);
  await t.ship(t.zip('a', { version: '0.3.0', build: 2 }));
  assert.equal((await t.check(t.dana.key, { platform: 'win32-x64' })).result.isError, true);
  t.store.items.get('config:donut-releases').data.releases[0].payload = '{}';
  const damaged = (await t.check(t.dana.key)).result;
  assert.equal(damaged.isError, true); assert.match(damaged.content[0].text, /could not be read/);
});

test('the file downloads in parts with the key in the header, and joins to the same hash', async () => {
  const t = await rig(); const z = t.zip('a', { version: '0.3.0', build: 2 });
  await t.ship(z);
  const query = part => ({ platform: 'darwin-x64', build: 2, part });
  const got = [];
  for (const part of [0, 1]) { const r = await t.get(t.dana.key, query(part)); assert.equal(r.status, 200); assert.equal(r.headers.get('location'), null); got.push(Buffer.from(await r.arrayBuffer())); }
  assert.equal(got[0].length, PART_SIZE); assert.ok(Buffer.concat(got).equals(readFileSync(z.file)));
  assert.equal((await t.get(t.dana.key, query(2))).status, 404);
  assert.equal((await t.get(null, query(0))).status, 401);
  assert.equal((await t.get(null, { ...query(0), key: t.dana.key })).status, 401, 'a key in the address opens nothing');
  t.parts.set([...t.parts.keys()][0], Buffer.from('short'));
  assert.equal((await t.get(t.dana.key, query(0))).status, 503);
});

test('a removed person or a revoked key gets nothing', async () => {
  const t = await rig();
  await t.ship(t.zip('a', { version: '0.3.0', build: 2 }));
  t.env.A2Z_USERS = people(false); clearUsersCache();
  assert.equal((await t.check(t.dana.key)).status, 401);
  assert.equal((await t.get(t.dana.key, { platform: 'darwin-x64', build: 2, part: 0 })).status, 401);
  t.env.A2Z_USERS = people(true); clearUsersCache();
  assert.equal((await t.check(t.dana.key)).status, 200);
  await revokeKey(t.store, t.dana.id);
  assert.equal((await t.check(t.dana.key)).status, 401);
});

test('a person cannot list, upload, publish or withdraw', async () => {
  const t = await rig(); const call = client(base, t.dana.key, (url, init) => route(new Request(url, init), { env: t.env, openStore: async () => t.store, files: {} }));
  for (const args of [['GET'], ['PUT', { sha256: 'a'.repeat(64), part: 0 }, Buffer.from('x')], ['POST', {}, { action: 'publish' }], ['POST', {}, { action: 'withdraw', platform: 'darwin-x64', build: 2 }]]) {
    await assert.rejects(call(...args), /Owner key required/);
  }
});

test('one channel: every client gets the newest release it can accept, and older or repeated builds are refused', async () => {
  const t = await rig();
  await t.ship(t.zip('a', { version: '0.3.0', build: 2 }));
  const b = t.zip('b', { version: '0.4.0', build: 3 });
  // A release that was signed and published as beta before there was one channel.
  const key = createPrivateKey({ key: readFileSync(t.keyFile), passphrase: PASSWORD });
  const old = JSON.stringify({ ...JSON.parse(preview(t.ready(b)).record.payload), channel: 'beta' });
  const signed = { payload: old, signature: sign(null, Buffer.from(old), key).toString('base64') };
  await assert.rejects(t.owner('POST', {}, { action: 'publish', ...signed }), /one release channel/, 'nothing new goes out as beta');
  t.store.items.get('config:donut-releases').data.releases.push({ ...signed, withdrawnAt: null });
  const bytes = readFileSync(b.file), { sha256 } = JSON.parse(old);
  for (let part = 0; part * PART_SIZE < bytes.length; part++) t.parts.set(sha256 + '/' + part, bytes.subarray(part * PART_SIZE, (part + 1) * PART_SIZE));
  const build = async channel => (await t.check(t.dana.key, { channel })).result.structuredContent.latest.build;
  assert.equal(await build('stable'), 2, 'an installed app that says stable rejects a beta payload, so it is never handed one');
  assert.equal(await build(undefined), 2); assert.equal(await build('beta'), 3);
  await t.ship(b);
  for (const channel of ['stable', 'beta', undefined]) {
    const { latest, payload } = (await t.check(t.dana.key, { channel })).result.structuredContent;
    assert.deepEqual([latest.build, latest.channel, JSON.parse(payload).channel], [3, 'stable', 'stable']);
  }
  await assert.rejects(t.ship(b), /not newer/);
  await assert.rejects(t.ship(t.zip('c', { version: '0.4.0', build: 3 })), /not newer/);
  await assert.rejects(t.ship(t.zip('d', { version: '0.3.9', build: 4 })), /older than a published version/);
  await t.ship(t.zip('w', { version: '0.4.0', build: 1, platform: 'win32-x64' }));
  assert.equal((await t.check(t.dana.key, { platform: 'win32-x64' })).result.structuredContent.latest.platform, 'win32-x64');
});

test('a withdrawn release is no longer offered or downloadable', async () => {
  const t = await rig();
  await t.ship(t.zip('a', { version: '0.3.0', build: 2 })); await t.ship(t.zip('b', { version: '0.4.0', build: 3 }));
  await t.owner('POST', {}, { action: 'withdraw', platform: 'darwin-x64', build: 3 });
  const data = (await t.check(t.dana.key, { version: '0.4.0', build: 3 })).result.structuredContent;
  assert.deepEqual([data.latest.build, data.updateAvailable, data.currentWithdrawn], [2, false, true]);
  assert.equal((await t.get(t.dana.key, { platform: 'darwin-x64', build: 3, part: 0 })).status, 404);
  await assert.rejects(t.owner('POST', {}, { action: 'withdraw', platform: 'darwin-x64', build: 9 }), /No published release/);
});

test('publish refuses a missing part, a changed file and a changed published file', async () => {
  const t = await rig(); const z = t.zip('a', { version: '0.3.0', build: 2 }), out = t.ready(z);
  const { record, release } = preview(out);
  await assert.rejects(t.owner('POST', {}, { action: 'publish', payload: record.payload, signature: record.signature }), /Part 0 of the file is missing/);
  await publish(out, t.owner, () => {});
  const x = Buffer.from('x');
  await assert.rejects(t.owner('PUT', { sha256: release.sha256, part: 0, partSha256: createHash('sha256').update(x).digest('hex') }, x), /already published/);
  await assert.rejects(t.owner('PUT', { sha256: 'a'.repeat(64), part: 0, partSha256: 'b'.repeat(64) }, x), /damaged on the way/);
  appendFileSync(z.file, 'x');
  assert.throws(() => preview(out), /zip changed after prepare/);
});

test('a copy that reads back wrong is withdrawn at once', async () => {
  const t = await rig(); const out = t.ready(t.zip('a', { version: '0.3.0', build: 2 }));
  const call = async (method, query, body) => {
    const r = await t.owner(method, query, body);
    if (method === 'POST' && body.action === 'publish') { const [path, bytes] = [...t.parts][0]; bytes[0] ^= 1; t.parts.set(path, bytes); }
    return r;
  };
  await assert.rejects(publish(out, call, () => {}), /does not match. The release was withdrawn/);
  assert.equal((await t.check(t.dana.key)).result.isError, true);
});

test('prepare refuses the wrong app, version, password and an unprotected or in-repo key', async () => {
  const t = await rig();
  assert.throws(() => t.ready(t.zip('a', { version: '0.3.0', build: 2, appId: 'com.example.other' })), /com\.example\.other/);
  const z = t.zip('b', { version: '0.3.0', build: 2 });
  assert.throws(() => t.ready(z, { version: '0.3.1' }), /not 0\.3\.1/);
  assert.throws(() => t.ready(z, { password: 'wrong' }));
  assert.throws(() => t.ready(z, { minimum: '0.9.0' }), /minimum version/);
  assert.equal(statSync(t.keyFile).mode & 0o777, 0o600); assert.match(readFileSync(t.keyFile, 'utf8'), /ENCRYPTED PRIVATE KEY/);
  assert.throws(() => keygen(t.keyFile, PASSWORD), /EEXIST/);
  assert.throws(() => keygen(join(t.root, 'k2.pem'), 'short'), /12 characters/);
  mkdirSync(join(t.root, '.git'));
  assert.throws(() => keygen(join(t.root, 'inside.pem'), PASSWORD), /inside a git repository/);
  const sample = JSON.parse(preview(t.ready(z)).record.payload);
  for (const change of [{ platform: 'linux-x64' }, { appId: 'x' }, { size: 0 }, { build: 1.5 }, { url: 'https://evil.test' }]) assert.throws(() => parsePayload(JSON.stringify({ ...sample, ...change })), RangeError);
  assert.equal(latestRelease([], { platform: 'darwin-x64', channel: 'stable' }), null);
});

test('storage uses the private bucket, hides the key from errors, and is an error when not set up', async () => {
  assert.throws(() => releaseFiles({}), /not set up/);
  const seen = [];
  const files = releaseFiles({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'sample-service' }, async (url, init) => { seen.push([init.method, url.pathname]); return new Response(null, { status: init.method === 'POST' ? 500 : 404 }); });
  assert.equal(await files.get('x/0'), null); assert.equal(await files.size('x/0'), null);
  await assert.rejects(files.put('x/0', Buffer.from('a')), error => /HTTP 500/.test(error.message) && !/sample-service/.test(error.message));
  assert.deepEqual(seen, [['GET', '/storage/v1/object/authenticated/a2z-donut-releases/x/0'], ['HEAD', '/storage/v1/object/authenticated/a2z-donut-releases/x/0'], ['POST', '/storage/v1/object/a2z-donut-releases/x/0']]);
});
