// Donut release tool, for the owner's Mac. Nothing is published until you type the confirm line.
//   node scripts/donut-release.mjs keygen  <key file outside any repo>
//   node scripts/donut-release.mjs prepare <Donut zip> --key <key file> --platform darwin-x64 --version 0.3.0 --build 2 \
//        --notes <text file> [--minimum 0.2.0]      writes <zip>.release.json next to the zip
//   node scripts/donut-release.mjs preview <zip>.release.json
//   node scripts/donut-release.mjs publish <zip>.release.json
//   node scripts/donut-release.mjs list
//   node scripts/donut-release.mjs withdraw --platform darwin-x64 --build 2
// One release channel: a published release is offered to everyone.
// Settings: A2Z_MCP_URL (https address of the MCP server). The key password and the owner key (DONUT_KEY) are asked for, hidden.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { APP_ID, PART_SIZE, parsePayload, partCount, partLength, signPayload, verifyPayload } from '../netlify/functions/lib/donut-release.mjs';

const fail = message => { throw new Error(message); };
const spki = key => (key.type === 'public' ? key : createPublicKey(key)).export({ type: 'spki', format: 'der' });
export const keyIdOf = key => createHash('sha256').update(spki(key)).digest('hex').slice(0, 16);

export function keygen(file, password) {
  const path = resolve(file);
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) fail('That folder is inside a git repository. Choose a folder outside every repo.');
    if (dir === dirname(dir)) break;
  }
  if ((password || '').length < 12) fail('Use a password of 12 characters or more.');
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: password }), { mode: 0o600, flag: 'wx' });
  return { keyId: keyIdOf(privateKey), publicKey: spki(privateKey).toString('base64') };
}

function hashFile(file) {
  const hash = createHash('sha256'), fd = openSync(file, 'r'), buffer = Buffer.alloc(PART_SIZE);
  try { for (let n; (n = readSync(fd, buffer, 0, PART_SIZE, null)) > 0;) hash.update(buffer.subarray(0, n)); } finally { closeSync(fd); }
  return hash.digest('hex');
}

// The app inside the zip must say the same ID, version and build as the release.
function insideZip(zip, platform) {
  const read = name => execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    if (platform.startsWith('win32')) return JSON.parse(read('donut-build.json'));
    const plist = read('Donut.app/Contents/Info.plist');
    const value = key => new RegExp('<key>' + key + '</key>\\s*<string>([^<]*)</string>').exec(plist)?.[1];
    return { appId: value('CFBundleIdentifier'), version: value('CFBundleShortVersionString'), build: Number(value('CFBundleVersion')) };
  } catch { return fail('The zip does not hold a Donut app for ' + platform + '.'); }
}

export function prepare(zip, { key, password, platform, version, build, notes, minimum = version, now = Date.now() }) {
  const privateKey = createPrivateKey({ key: readFileSync(key), passphrase: password });
  const app = insideZip(zip, platform);
  if (app.appId !== APP_ID || app.version !== version || app.build !== Number(build)) {
    fail('The app in the zip is ' + app.appId + ' ' + app.version + ' build ' + app.build + ', not ' + version + ' build ' + build + '.');
  }
  const payload = JSON.stringify({ schema: 1, appId: APP_ID, platform, channel: 'stable', version, build: Number(build), minimumVersion: minimum,
    notes: notes.trim(), size: statSync(zip).size, sha256: hashFile(zip), keyId: keyIdOf(privateKey), publishedAt: new Date(now).toISOString() });
  parsePayload(payload);
  const out = zip + '.release.json';
  writeFileSync(out, JSON.stringify({ file: resolve(zip), publicKey: spki(privateKey).toString('base64'), payload, signature: signPayload(payload, privateKey) }, null, 2) + '\n');
  return out;
}

export function preview(file) {
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const release = parsePayload(record.payload);
  if (release.channel !== 'stable') fail('This was prepared for the old beta channel. Run prepare again.');
  const publicKey = createPublicKey({ key: Buffer.from(record.publicKey, 'base64'), type: 'spki', format: 'der' });
  if (keyIdOf(publicKey) !== release.keyId || !verifyPayload(record.payload, record.signature, publicKey)) fail('The signature is wrong. Run prepare again.');
  if (statSync(record.file).size !== release.size || hashFile(record.file) !== release.sha256) fail('The zip changed after prepare. Run prepare again.');
  return { record, release };
}

export function client(url, key, fetchImpl = fetch) {
  const base = new URL('/api/donut/release', url);
  if (base.protocol !== 'https:' && base.hostname !== '127.0.0.1') fail('A2Z_MCP_URL must use https.');
  return async (method, query = {}, body) => {
    const target = new URL(base);
    for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(target, { method, redirect: 'error', signal: AbortSignal.timeout(120000), headers: { authorization: 'Bearer ' + key },
          body: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body });
      } catch (error) { if (attempt >= 4 || method === 'POST') throw error; }
      if (response?.ok) return response;
      const retry = method !== 'POST' && (!response || response.status === 429 || response.status >= 500);
      if (!retry || attempt >= 4) fail((await response?.json().catch(() => null))?.error || 'The server answered HTTP ' + response?.status + '.');
      await new Promise(done => setTimeout(done, attempt * 2000));
    }
  };
}

export async function publish(file, call, log = console.log) {
  const { record, release } = preview(file);
  const count = partCount(release.size), fd = openSync(record.file, 'r');
  const partOf = part => { const bytes = Buffer.alloc(partLength(release.size, part)); readSync(fd, bytes, 0, bytes.length, part * PART_SIZE); return bytes; };
  try {
    const { releases } = await (await call('GET')).json();
    // A file that is already published (an old beta moving to stable) is not sent again.
    if (!releases.some(item => item.sha256 === release.sha256)) {
      for (let part = 0; part < count; part++) {
        const bytes = partOf(part);
        await call('PUT', { sha256: release.sha256, part, partSha256: createHash('sha256').update(bytes).digest('hex') }, bytes);
        log('Uploaded part ' + (part + 1) + ' of ' + count);
      }
    }
    await call('POST', {}, { action: 'publish', payload: record.payload, signature: record.signature });
    // Read it back the way a user's Donut does. A bad copy is withdrawn at once.
    const hash = createHash('sha256');
    try {
      for (let part = 0; part < count; part++) hash.update(Buffer.from(await (await call('GET', { platform: release.platform, build: release.build, part })).arrayBuffer()));
      if (hash.digest('hex') !== release.sha256) fail('The published copy does not match.');
    } catch (error) {
      await call('POST', {}, { action: 'withdraw', platform: release.platform, build: release.build });
      fail(error.message + ' The release was withdrawn.');
    }
  } finally { closeSync(fd); }
  return release;
}

const describe = r => [r.version + ' build ' + r.build + ', ' + r.platform, 'Oldest version allowed: ' + r.minimumVersion,
  'Size: ' + (r.size / 1e6).toFixed(1) + ' MB', 'SHA-256: ' + r.sha256, 'Signing key: ' + r.keyId, 'Notes:', r.notes].join('\n');

function ask(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) return Promise.reject(new Error('Run this in a terminal.'));
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise(done => {
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write('\n'); done(answer.trim()); });
    if (hidden) rl._writeToOutput = () => {};
  });
}

async function main([command, ...rest]) {
  const options = {}, files = [];
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) options[rest[i].slice(2)] = rest[++i]; else files.push(rest[i]);
  const server = async () => client(process.env.A2Z_MCP_URL || fail('Set A2Z_MCP_URL first.'), await ask('Owner key (hidden): ', { hidden: true }));
  const confirm = async text => { if (await ask('Type "' + text + '" to go on: ') !== text) fail('Stopped. Nothing was changed.'); };
  if ('channel' in options) fail('--channel is gone. Every release goes to everyone.');
  switch (command) {
    case 'keygen': {
      const password = await ask('New password for the signing key (hidden): ', { hidden: true });
      if (password !== await ask('Same password again (hidden): ', { hidden: true })) fail('The passwords differ.');
      const made = keygen(files[0] || fail('Give a file path.'), password);
      return console.log('Key ID: ' + made.keyId + '\nPublic key (safe to share, goes into Donut): ' + made.publicKey + '\nBack up the key file and password in two safe places.');
    }
    case 'prepare': {
      for (const name of ['key', 'platform', 'version', 'build', 'notes']) if (!options[name]) fail('Missing --' + name + '.');
      const out = prepare(files[0] || fail('Give the zip.'), { ...options, notes: readFileSync(options.notes, 'utf8'), password: await ask('Signing key password (hidden): ', { hidden: true }) });
      return console.log(describe(preview(out).release) + '\n\nWrote ' + out + '. Nothing was sent.');
    }
    case 'preview': return console.log(describe(preview(files[0]).release) + '\n\nSignature and file are good. Nothing was sent.');
    case 'publish': {
      const { release } = preview(files[0]);
      console.log(describe(release) + '\n');
      console.log('Everyone on ' + release.platform + ' will be asked to update.');
      await confirm('publish ' + release.version);
      await publish(files[0], await server());
      return console.log('Published and read back: the copy on the server matches.');
    }
    case 'list': {
      const { releases } = await (await (await server())('GET')).json();
      return console.log(releases.map(r => [r.platform, r.channel, r.version, 'build ' + r.build, r.withdrawnAt ? 'WITHDRAWN' : 'live'].join('  ')).join('\n') || 'No releases.');
    }
    case 'withdraw': {
      if (!options.platform || !options.build) fail('Give --platform and --build.');
      await confirm('withdraw ' + options.platform + ' ' + options.build);
      await (await server())('POST', {}, { action: 'withdraw', platform: options.platform, build: Number(options.build) });
      return console.log('Withdrawn. New checks no longer offer it. Computers that already have it need a newer build.');
    }
    default: return fail('Use keygen, prepare, preview, publish, list or withdraw. See the top of this file.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch(error => { console.error('STOP: ' + error.message); process.exit(1); });
