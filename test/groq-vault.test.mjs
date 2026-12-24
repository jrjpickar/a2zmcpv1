import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test, { beforeEach } from 'node:test';
import handler from '../netlify/functions/groq-keys.mjs';
import { actions } from '../netlify/functions/lib/actions.mjs';
import { createMarketplaceSession, decryptHighLevelContext, marketplaceIdentity } from '../netlify/functions/lib/dashboard-auth.mjs';
import { signInMailbox } from '../netlify/functions/lib/caller-mailbox.mjs';
import { groqModelName } from '../netlify/functions/lib/groq.mjs';
import { resetVaultState, VAULT_KEY, withBackupKeys } from '../netlify/functions/lib/groq-vault.mjs';
import { supabaseStore } from '../netlify/functions/lib/jarvis-store.mjs';
import { createKey, keyAuth } from '../netlify/functions/lib/user-keys.mjs';
import { clearUsersCache, createDirectory, parseUsers } from '../netlify/functions/lib/users.mjs';

const MAIN = 'gsk_' + 'M'.repeat(40), ONE = 'gsk_' + 'A'.repeat(36) + '1111', TWO = 'gsk_' + 'B'.repeat(36) + '2222';
const CHAT = 'https://api.groq.com/openai/v1/chat/completions';
const people = { u_aaaaaaaaaa: { name: 'Owner', ghlUserId: 'owner', roles: ['admin'] }, u_bbbbbbbbbb: { name: 'Admin', ghlUserId: 'admin2', roles: ['admin'] },
  u_cccccccccc: { name: 'Imported', ghlUserId: 'imported', roles: [] }, u_dddddddddd: { name: 'Viewer', ghlUserId: 'viewer', roles: ['dashboard'] } };
function memory() {
  const map = new Map(); let n = 0;
  return { map, async getWithMetadata(key) { const e = map.get(key); return e ? structuredClone(e) : null; },
    async setJSON(key, data, { onlyIfNew, onlyIfMatch } = {}) {
      const old = map.get(key);
      if ((onlyIfNew && old) || (onlyIfMatch && old?.etag !== onlyIfMatch)) return { modified: false };
      map.set(key, { data: structuredClone(data), etag: 'e' + ++n }); return { modified: true, etag: 'e' + n };
    }, async delete(key) { map.delete(key); } };
}
function world(extra = {}) {
  const store = memory();
  store.map.set('config:users', { etag: 'x', data: { version: 1, managed: true, versions: [{ version: 1, value: people }] } });
  const env = { GHL_APP_SHARED_SECRET: 'shared', GHL_SESSION_SECRET: 's'.repeat(32), GHL_MARKETPLACE_COMPANY_ID: 'c', GHL_LOCATION_ID: 'l',
    DASHBOARD_KEY: 'd'.repeat(32), DONUT_KEY: 'a'.repeat(64), A2Z_OWNER_GHL_USER_ID: 'owner', A2Z_VAULT_KEY: '0f'.repeat(32), GROQ_API_KEY: MAIN, ...extra };
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([String(url), init.headers.Authorization]); return Response.json({}); };
  const call = (who, body, headers = {}) => handler(new Request('https://a2z.test/api/groq-keys', { method: body ? 'POST' : 'GET',
    headers: { ...(who && { 'x-a2z-session': createMarketplaceSession({ userId: who, companyId: 'c', activeLocation: 'l' }, env).token }),
      ...(body && { origin: 'https://a2z.test', 'content-type': 'application/json' }), ...headers }, ...(body && { body: typeof body === 'string' ? body : JSON.stringify(body) }) }),
  { env, openStore: async () => store, fetchImpl });
  return { env, store, call, seen, openStore: async () => store };
}
beforeEach(() => { resetVaultState(); clearUsersCache(); });

test('only the owner, signed in through HighLevel, can open the backup keys', async () => {
  const w = world();
  assert.equal((await w.call('owner')).status, 200);
  for (const [who, status] of [['admin2', 403], ['viewer', 403], ['imported', 401], ['stranger', 401], [null, 401]]) assert.equal((await w.call(who)).status, status, String(who));
  for (const key of [w.env.DASHBOARD_KEY, w.env.DONUT_KEY]) assert.equal((await w.call(null, null, { 'x-a2z-key': key })).status, 403);
  assert.equal((await w.call(null, null, { authorization: 'Bearer ' + w.env.DONUT_KEY })).status, 401);
  const add = { action: 'add', label: 'One', key: ONE };
  assert.equal((await w.call('admin2', add)).status, 403);
  assert.equal((await w.call('owner', add, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await w.call('owner', add, { 'content-type': 'text/plain' })).status, 415);
  assert.equal(w.store.map.has(VAULT_KEY), false);
  assert.equal((await world({ A2Z_OWNER_GHL_USER_ID: '' }).call('owner')).status, 403);
  assert.equal((await world({ A2Z_VAULT_KEY: 'short' }).call('owner', add)).status, 503);
});

test('a key is checked with Groq, stored only as ciphertext, never returned or logged, and can be removed', async t => {
  const w = world(), lines = [];
  for (const name of ['log', 'info', 'warn', 'error']) t.mock.method(console, name, (...args) => lines.push(args.join(' ')));
  const response = await w.call('owner', { action: 'add', label: 'One', key: ONE });
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(w.seen, [['https://api.groq.com/openai/v1/models/openai%2Fgpt-oss-120b', 'Bearer ' + ONE]]);
  const data = JSON.parse(text);
  assert.equal(data.keys[0].ending, '1111');
  for (const place of [text, JSON.stringify([...w.store.map]), lines.join('\n')]) { assert.ok(!place.includes(ONE)); assert.ok(!place.includes('A'.repeat(12))); }
  assert.equal((await w.call('owner', { action: 'add', label: 'Again', key: ONE })).status, 400);
  assert.equal((await w.call('owner', { action: 'add', label: 'Main', key: MAIN })).status, 400);
  // A changed record, a swapped record or another vault key gives nothing.
  assert.equal((await (await world({ A2Z_VAULT_KEY: 'ab'.repeat(32) }).call('owner')).json()).keys.length, 0);
  const record = w.store.map.get(VAULT_KEY).data.keys[0], id = record.id;
  record.id = '0'.repeat(16);
  assert.equal((await (await w.call('owner')).json()).keys[0].usable, false);
  record.id = id;
  assert.equal((await (await w.call('owner', { action: 'remove', id })).json()).keys.length, 0);
});

test('hostile input is refused with a fixed message and storage uses a fixed key', async () => {
  const w = world();
  for (const body of [{ action: 'add', label: "x'; DROP TABLE a2z_jarvis_kv;--", key: ONE }, { action: 'add', label: '<img src=x>', key: ONE },
    { action: 'add', label: 'ok', key: "gsk_' OR 1=1 --" }, { action: 'add', label: 'ok', key: ONE + '\r\nX-Evil: 1' }, { action: 'add', label: { $ne: 1 }, key: [ONE] },
    { action: 'remove', id: "1' OR '1'='1" }, { action: 'remove', id: '__proto__' }, { action: 'reveal' }, '{"key":"' + ONE + '"', '[]']) {
    const response = await w.call('owner', body), text = await response.text();
    assert.equal(response.status, 400, text);
    assert.ok(!text.includes('gsk_A'));
  }
  assert.equal(w.seen.length, 0);
  assert.equal(w.store.map.has(VAULT_KEY), false);
  // The Supabase adapter sends the value as a JSON body and the key as an encoded filter. No SQL text is built.
  const sent = [];
  const db = supabaseStore({ url: 'https://db.test', key: 'k', fetchImpl: async (url, init) => { sent.push([url, init]); return Response.json([], { status: 201 }); } });
  await db.setJSON(VAULT_KEY, { keys: ["'; DROP TABLE x;--"] }, { onlyIfNew: true });
  assert.equal(sent[0][0].href, 'https://db.test/rest/v1/a2z_jarvis_kv');
  assert.equal(JSON.parse(sent[0][1].body).data.keys[0], "'; DROP TABLE x;--");
});

test('backups take over on limits, refusals and outages, only for Groq, and the body never changes', async () => {
  const w = world();
  await w.call('owner', { action: 'add', label: 'One', key: ONE });
  await w.call('owner', { action: 'add', label: 'Two', key: TWO });
  const replies = { [MAIN]: 429, [ONE]: 401, [TWO]: 200 }, tries = [];
  const base = async (url, init) => { const key = new Headers(init.headers).get('authorization').slice(7); tries.push([key, init.body]); return new Response('{}', { status: replies[key] ?? 200, headers: { 'retry-after': '60' } }); };
  let clock = Date.now();
  const f = withBackupKeys(base, { env: w.env, openStore: w.openStore, now: () => clock });
  const send = (url = CHAT, key = MAIN) => f(url, { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: '{"model":"m"}' });
  assert.equal((await send()).status, 200);
  assert.deepEqual(tries.splice(0), [[MAIN, '{"model":"m"}'], [ONE, '{"model":"m"}'], [TWO, '{"model":"m"}']]);
  assert.equal((await send()).status, 200);
  assert.deepEqual(tries.splice(0).map(([key]) => key), [TWO], 'limited and refused keys rest');
  clock += 61000; replies[MAIN] = 200;
  await send();
  assert.deepEqual(tries.splice(0).map(([key]) => key), [MAIN]);
  // Main rests for one model only, and it is asked last when no backup can answer.
  replies[MAIN] = 429; replies[ONE] = replies[TWO] = 503;
  await send();
  tries.length = 0; replies[MAIN] = 200;
  assert.equal((await send()).status, 200);
  assert.deepEqual(tries.splice(0).map(([key]) => key), [TWO, MAIN]);
  await f(CHAT, { method: 'POST', headers: { Authorization: 'Bearer ' + MAIN }, body: '{"model":"other"}' });
  assert.deepEqual(tries.splice(0).map(([key]) => key), [MAIN]);
  clock += 61000; replies[TWO] = 200;
  for (const url of ['https://api.groq.com.evil.test/x', 'http://api.groq.com/x', 'https://example.test/']) { replies[MAIN] = 500; assert.equal((await send(url)).status, 500); assert.deepEqual(tries.splice(0).map(([key]) => key), [MAIN]); }
  replies[TWO] = 500; replies[ONE] = 500;
  assert.equal((await send()).status, 500);
  tries.length = 0;
  replies[MAIN] = 400;
  assert.equal((await send()).status, 400);
  assert.equal(tries.length, 1, 'a bad request is not repeated');
  assert.equal(withBackupKeys(base, { env: { GROQ_API_KEY: MAIN } }), base);
});

test('no agent, MCP tool or prompt code can read the vault', () => {
  const root = new URL('../netlify/functions/', import.meta.url);
  const readers = [];
  for (const dir of ['', 'lib/', 'lib/intel/', 'lib/voice/']) for (const file of readdirSync(new URL(dir, root)).filter(name => name.endsWith('.mjs'))) {
    const source = readFileSync(new URL(dir + file, root), 'utf8');
    if (/listBackupKeys|addBackupKey|removeBackupKey|vault\/groq|VAULT_KEY\b/.test(source)) readers.push(dir + file);
  }
  assert.deepEqual(readers.sort(), ['groq-keys.mjs', 'lib/groq-vault.mjs']);
  assert.ok(!actions.some(entry => /groq|vault|secret/i.test(entry.name)));
});

test('120b is the model unless another model was chosen on purpose', () => {
  for (const value of [undefined, '', ' ', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b']) assert.equal(groqModelName(value), 'openai/gpt-oss-120b');
  assert.equal(groqModelName('other/model'), 'other/model');
});

test('an imported person with no permission cannot open the app; a granted one can', () => {
  const { env } = world();
  const directory = createDirectory(parseUsers(people), true, true);
  const open = (userId, e = env) => Boolean(marketplaceIdentity({ userId, companyId: 'c', activeLocation: 'l' }, e, directory));
  assert.deepEqual(['owner', 'admin2', 'viewer', 'imported', 'stranger'].map(id => open(id)), [true, true, true, false, false]);
  assert.equal(open('imported', { ...env, GHL_MARKETPLACE_ALLOWED_USERS: 'imported' }), true, 'the old allowlist still counts until the person is saved in the editor');
});

test('a person key loses admin and mail as soon as the person does', async () => {
  const w = world(), record = w.store.map.get('config:users').data.versions[0].value = structuredClone(people);
  record.u_bbbbbbbbbb.roles = ['admin', 'mailbox'];
  const directory = () => createDirectory(parseUsers(record), true, true);
  const admin = await createKey(w.store, { uid: 'u_bbbbbbbbbb', roles: ['admin', 'estimator'] }, { directory: directory() });
  const scopes = async () => { clearUsersCache(); return (await keyAuth(new Request('https://x.test', { headers: { authorization: 'Bearer ' + admin.key } }), { env: w.env, openStore: w.openStore }))?.scopes; };
  assert.ok((await scopes()).has('mail:read') && (await scopes()).has('desk:write'));
  record.u_bbbbbbbbbb.roles = ['admin'];
  assert.ok(!(await scopes()).has('mail:read') && !(await scopes()).has('mail:draft') && (await scopes()).has('desk:write'));
  record.u_bbbbbbbbbb.roles = [];
  assert.ok(!(await scopes()).has('desk:write') && (await scopes()).has('desk:read'), 'only the estimator role is left');
  await assert.rejects(createKey(w.store, { uid: 'u_bbbbbbbbbb', roles: ['admin'] }, { directory: directory() }), /not an administrator/);
});

test('the mailbox is looked up by user ID; an address in the page context is ignored', async () => {
  const { env } = world();
  const directory = createDirectory(parseUsers({ ...people, u_aaaaaaaaaa: { ...people.u_aaaaaaaaaa, roles: ['admin', 'mailbox'] } }), true, true);
  const access = marketplaceIdentity({ userId: 'owner', companyId: 'c', activeLocation: 'l', email: 'colleague@example.test' }, env, directory);
  assert.equal(access.email, undefined);
  assert.equal(await signInMailbox({ ...access, email: 'colleague@example.test' }, env, { lookup: async user => ({ email: { address: user.ghlUserId + '@example.test', lookup: 'ok' } }) }), 'owner@example.test');
  await assert.rejects(signInMailbox({ ...access, email: 'colleague@example.test' }, env, { lookup: async () => ({ email: { address: null, lookup: 'denied' } }) }), /users\.readonly/);
});

test('an edited HighLevel context is refused', () => {
  const salt = Buffer.from('saltsalt'), secret = 'shared';
  let last = Buffer.alloc(0), key = Buffer.alloc(0);
  while (key.length < 48) { last = createHash('md5').update(Buffer.concat([last, Buffer.from(secret), salt])).digest(); key = Buffer.concat([key, last]); }
  const cipher = createCipheriv('aes-256-cbc', key.subarray(0, 32), key.subarray(32, 48));
  const body = Buffer.concat([cipher.update(JSON.stringify({ userName: 'N'.repeat(60), userId: 'someone' })), cipher.final()]);
  const pack = data => Buffer.concat([Buffer.from('Salted__'), salt, data]).toString('base64');
  assert.equal(decryptHighLevelContext(pack(body), secret).userId, 'someone');
  let accepted = 0;
  for (let i = 1; i < 256; i++) { const edited = Buffer.from(body); edited[20] ^= i; try { decryptHighLevelContext(pack(edited), secret); accepted++; } catch { /* refused */ } }
  assert.equal(accepted, 0);
});

test('Jose uses every Groq account for both models, and when all are limited he reports the shortest wait', async () => {
  const { reason } = await import('../netlify/functions/lib/voice/providers.mjs');
  const w = world({ VOICE_APPROVED_REASONING: 'groq' });
  for (const [label, key] of [['One', ONE], ['Two', TWO]]) assert.ok((await w.call('owner', { action: 'add', label, key })).status < 300);
  const asked = [], name = { [MAIN]: 'main', [ONE]: 'one', [TWO]: 'two' };
  let answers = () => 0;
  const fetchImpl = withBackupKeys(async (_url, init) => {
    const account = name[new Headers(init.headers).get('authorization').slice(7)], model = JSON.parse(init.body).model.split('-').at(-1), wait = answers(account, model);
    asked.push(account + ' ' + model);
    return wait ? new Response('', { status: 429, headers: { 'retry-after': String(wait) } }) : Response.json({ choices: [{ message: { content: 'ok' } }] });
  }, { env: w.env, openStore: w.openStore });
  const ask = () => reason({ env: w.env, signal: new AbortController().signal, fetchImpl }, []);
  answers = account => (account === 'main' ? 40 : 0);
  assert.equal((await ask()).model, 'openai/gpt-oss-120b', 'another account keeps 120b going');
  assert.equal((await ask()).model, 'openai/gpt-oss-120b');
  assert.deepEqual(asked, ['main 120b', 'one 120b', 'one 120b'], 'the limited account is left alone');
  asked.length = 0;
  answers = (account, model) => (model === '120b' ? 40 : account === 'two' ? 0 : 40);
  assert.equal((await ask()).model, 'openai/gpt-oss-20b');
  assert.equal(asked.at(-1), 'two 20b');
  resetVaultState(); asked.length = 0;
  answers = account => ({ main: 50, one: 20, two: 90 })[account];
  w.env = { ...w.env }; // a fresh process
  const again = withBackupKeys(async (_url, init) => new Response('', { status: 429, headers: { 'retry-after': String(answers(name[new Headers(init.headers).get('authorization').slice(7)])) } }), { env: w.env, openStore: w.openStore });
  await assert.rejects(reason({ env: w.env, signal: new AbortController().signal, fetchImpl: again }, []), error => error.status === 429 && error.retryAfter >= 19 && error.retryAfter <= 20);
});
