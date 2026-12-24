// The release download of deploy/auto-update.sh against a local HTTP server, with the real curl.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve('deploy/auto-update.sh');
const sha1 = 'a'.repeat(40), sha2 = 'b'.repeat(40);
const digest = data => createHash('sha256').update(data).digest('hex');

// Sends the script's fixed hosts to the local server and leaves every other curl option as written.
const curl = `#!/usr/bin/env bash
base="http://127.0.0.1:$FAKE_PORT"; args=(); stdin=0
for a in "$@"; do
  case "$a" in
    https://api.github.com/*) a="$base/api/\${a#https://api.github.com/}";;
    http://127.0.0.1:8080/*) a="$base/app/\${a#http://127.0.0.1:8080/}";;
    https://hc.example*) a="$base/hc\${a#https://hc.example}";;
    =https) a="=http";;
    -) stdin=1;;
  esac
  args+=("$a")
done
if [ $stdin = 1 ]; then sed "s#https://blob.example#$base/blob#" | "$REAL_CURL" "\${args[@]}"; else "$REAL_CURL" "\${args[@]}"; fi
`;
const docker = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "load ") cat > "$FAKE_LOG.loaded"; [ "$FAKE_LOAD" != fail ] || exit 1;;
  "build --pull") [ "$FAKE_BUILD" != fail ] || exit 1;;
  "image inspect") case "$*" in *candidate*) echo sha256:new;; *) echo sha256:old;; esac;;
  "inspect -f") echo sha256:new;;
esac
exit 0
`;
const df = '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/x 9 9 ${FAKE_FREE_KB:-9000000} 9% /"\n';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'a2z-dl-'));
  const bin = join(root, 'bin'), repo = join(root, 'repo');
  mkdirSync(bin); mkdirSync(join(repo, 'server'), { recursive: true });
  const exe = (name, text) => writeFileSync(join(bin, name), text, { mode: 0o755 });
  exe('curl', curl); exe('docker', docker); exe('df', df);
  exe('flock', '#!/bin/sh\nexit 0\n');
  exe('sudo', '#!/bin/sh\necho "sudo $*" >> "$FAKE_LOG"\n');
  exe('sha256sum', '#!/bin/sh\nexec shasum -a 256 "$@"\n');
  writeFileSync(join(repo, '.env'), 'SECRET=keep\n');
  writeFileSync(join(repo, 'server/index.mjs'), 'old');
  const conf = (extra = '') => writeFileSync(join(repo, '.autoupdate.env'),
    'FOLLOW=github\nGITHUB_REPO=jrjpickar/a2zmcpv1\nGITHUB_TOKEN=fixture-token\nHC_DEPLOY_PING_URL=https://hc.example/ping\n' + extra);
  conf();

  const src = join(root, 'src', 'x');
  for (const [file, text] of Object.entries({ Dockerfile: 'FROM x', 'docker-compose.yml': 'services: {}', 'server/index.mjs': 'new' })) {
    mkdirSync(join(src, file, '..'), { recursive: true }); writeFileSync(join(src, file), text);
  }
  execFileSync('tar', ['czf', join(root, 'src.tgz'), '-C', join(root, 'src'), 'x']);
  const tarball = readFileSync(join(root, 'src.tgz'));

  const release = sha => {
    const dir = join(root, 'rel-' + sha[0]); mkdirSync(dir);
    writeFileSync(join(dir, 'images.raw'), randomBytes(3_000_000));
    execFileSync('gzip', ['-1', join(dir, 'images.raw')]);
    execFileSync('mv', [join(dir, 'images.raw.gz'), join(dir, 'images.tar.gz')]);
    writeFileSync(join(dir, 'commit'), sha + '\n');
    writeFileSync(join(dir, 'app.id'), 'sha256:' + '1'.repeat(64) + '\n');
    writeFileSync(join(dir, 'sandbox.id'), 'sha256:' + '2'.repeat(64) + '\n');
    execFileSync('zip', ['-q0', '../rel-' + sha[0] + '.zip', 'images.tar.gz', 'commit', 'app.id', 'sandbox.id'], { cwd: dir });
    return readFileSync(join(root, 'rel-' + sha[0] + '.zip'));
  };
  // What the fake GitHub serves. blob(request, response, count) may take over an answer by returning true.
  const gh = { sha: sha1, id: 41, zip: release(sha1), over: {}, blob: () => false, healthy: true, links: 0, ranges: [], pings: [], auth: [], tarballs: 0 };
  const server = createServer((req, res) => {
    const url = req.url;
    if (url.includes('/workflows/')) return res.end(JSON.stringify({ workflow_runs: [{ id: 7, head_sha: gh.sha, head_branch: 'main', event: 'push', head_repository: { full_name: 'jrjpickar/a2zmcpv1' } }] }));
    if (url.includes('/actions/artifacts?')) return res.end(JSON.stringify({ artifacts: [{ id: gh.id, expired: false, size_in_bytes: gh.zip.length, digest: 'sha256:' + digest(gh.zip), workflow_run: { head_sha: gh.sha, head_branch: 'main' }, ...gh.over }] }));
    if (url.includes('/actions/artifacts/')) { res.writeHead(302, { Location: `https://blob.example/x?sig=${++gh.links}` }); return res.end(); }
    if (url.includes('/tarball/')) { gh.tarballs++; return res.end(tarball); }
    if (url.startsWith('/hc')) { gh.pings.push(url); return res.end(); }
    if (url.startsWith('/app')) { res.statusCode = gh.healthy ? 200 : 503; return res.end(); }
    if (url.startsWith('/blob')) {
      gh.ranges.push(req.headers.range || ''); gh.auth.push(req.headers.authorization || '');
      if (gh.blob(req, res, gh.ranges.length)) return undefined;
      return serve(req, res);
    }
    res.statusCode = 404; return res.end();
  });
  // Answers a range request; stopAt ends the connection after that many bytes, hang keeps it open and silent.
  const serve = (req, res, { stopAt, hang } = {}) => {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] ?? 0), body = gh.zip.subarray(from);
    res.writeHead(from ? 206 : 200, { 'Content-Length': body.length, ...(from && { 'Content-Range': `bytes ${from}-${gh.zip.length - 1}/${gh.zip.length}` }) });
    if (stopAt === undefined) return res.end(body);
    return res.write(body.subarray(0, stopAt), () => { if (!hang) setTimeout(() => res.destroy(), 50); });
  };
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const log = join(root, 'docker.log');
  const realCurl = execFileSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
  const run = (env = {}) => new Promise(done => {
    const child = spawn('bash', [script], { env: { PATH: bin + ':' + process.env.PATH, A2Z_REPO: repo, A2Z_HEALTH_TRIES: '2', A2Z_HEALTH_SLEEP: '0',
      A2Z_INSTALL_PATH: '', A2Z_RETRY_SLEEP: '0', A2Z_STUCK_RUNS: '2', REAL_CURL: realCurl, FAKE_PORT: String(server.address().port), FAKE_LOG: log, ...env } });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.on('close', status => done({ status, out }));
  });
  const read = file => (existsSync(join(repo, file)) ? readFileSync(join(repo, file), 'utf8') : null);
  const downloads = join(repo, '.deploy-state/download');
  const partial = () => (existsSync(downloads) ? readdirSync(downloads).filter(f => f.endsWith('.part')) : []);
  const installed = r => {
    assert.equal(r.status, 0, r.out); assert.match(r.out, /Healthy on/);
    assert.equal(read('server/index.mjs'), 'new'); assert.equal(read('.env'), 'SECRET=keep\n');
    assert.equal(existsSync(downloads), false, 'the partial folder is removed after success');
  };
  return { gh, serve, run, read, conf, release, downloads, partial, installed, dockerLog: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    loaded: () => readFileSync(log + '.loaded') };
}

// Each test has its own folder and server, so three can run side by side.
describe('release download', { concurrency: 3 }, () => {

test('a dropped connection resumes in the same run with a new link and no token sent to storage', async t => {
  const s = await setup(t);
  s.gh.blob = (req, res, n) => n === 1 && (s.serve(req, res, { stopAt: 1_200_000 }), true);
  const r = await s.run();
  s.installed(r);
  assert.equal(s.gh.links, 2, 'each try asks for a new link');
  assert.equal(s.gh.ranges[0], ''); assert.match(s.gh.ranges[1], /^bytes=[1-9]\d*-$/);
  assert.deepEqual(s.gh.auth, ['', '']);
  assert.equal(s.loaded().length, 3_000_000, 'the joined image stream is complete');
  assert.doesNotMatch(r.out, /sig=|fixture-token/);
  assert.match(s.dockerLog(), /sudo bash .*install-dev-sandbox\.sh/);
});

test('a stalled download ends early, stays private, and a later run resumes it', async t => {
  const s = await setup(t);
  s.gh.blob = (req, res) => (s.serve(req, res, { stopAt: 1_500_000, hang: true }), true);
  const began = Date.now();
  const first = await s.run({ A2Z_STALL_SECONDS: '2' });
  assert.equal(first.status, 0, first.out);
  assert.ok(Date.now() - began < 60_000);
  assert.match(first.out, /Release download: 1 of 3 MB, 1 MB in \d+s this run\. The next run continues\. Runs without progress: 0\./);
  assert.equal(s.read('.deploy-state/failed'), null); assert.equal(s.read('server/index.mjs'), 'old');
  assert.deepEqual(s.partial(), [`${sha1}-41.part`]);
  assert.equal(statSync(s.downloads).mode & 0o777, 0o700);
  assert.equal(s.gh.tarballs, 0, 'the source is fetched only when the release is ready');
  s.gh.blob = () => false;
  s.installed(await s.run());
  assert.match(s.gh.ranges.at(-1), /^bytes=1\d{6}-$/);
});

test('an expired link is replaced and the partial file is kept', async t => {
  const s = await setup(t);
  s.gh.blob = (req, res, n) => {
    if (n === 1) { s.serve(req, res, { stopAt: 1_200_000 }); return true; }
    if (n === 2) { res.writeHead(403); res.end('expired'); return true; }
    return false;
  };
  s.installed(await s.run());
  assert.equal(s.gh.links, 3); assert.equal(s.gh.ranges[2], s.gh.ranges[1]);
});

test('a server that ignores ranges starts over and never joins two files', async t => {
  const s = await setup(t);
  s.gh.blob = (req, res, n) => {
    if (n === 1) { s.serve(req, res, { stopAt: 1_200_000 }); return true; }
    res.writeHead(200, { 'Content-Length': s.gh.zip.length }); res.end(s.gh.zip); return true;
  };
  const r = await s.run();
  s.installed(r);
  assert.match(r.out, /could not continue the partial file/);
  assert.equal(s.gh.ranges.at(-1), '');
});

test('a wrong hash is deleted and downloaded again, and never marks the commit as failed', async t => {
  const s = await setup(t);
  const bad = Buffer.from(s.gh.zip); bad[100] ^= 1;
  const serveBad = (req, res) => { res.writeHead(200, { 'Content-Length': bad.length }); res.end(bad); return true; };
  s.gh.blob = serveBad;
  const r = await s.run();
  assert.equal(r.status, 0, r.out); assert.match(r.out, /does not match GitHub's size and SHA-256/);
  assert.equal(s.gh.ranges.length, 2); assert.deepEqual(s.partial(), []);
  assert.equal(s.read('.deploy-state/failed'), null); assert.doesNotMatch(s.dockerLog(), /load/);
  s.gh.blob = (req, res, n) => n === 3 && serveBad(req, res);
  s.installed(await s.run());
});

test('a release without a SHA-256 is never used', async t => {
  const s = await setup(t); s.gh.over = { digest: null };
  const r = await s.run();
  assert.match(r.out, /no size or SHA-256/); assert.equal(s.gh.ranges.length, 0); assert.doesNotMatch(s.dockerLog(), /load|build/);
});

test('a newer commit removes the older partial file', async t => {
  const s = await setup(t);
  s.gh.blob = (req, res) => (s.serve(req, res, { stopAt: 1_200_000, hang: true }), true);
  await s.run({ A2Z_STALL_SECONDS: '2' });
  assert.deepEqual(s.partial(), [`${sha1}-41.part`]);
  Object.assign(s.gh, { sha: sha2, id: 42, zip: s.release(sha2) });
  await s.run({ A2Z_STALL_SECONDS: '2' });
  assert.deepEqual(s.partial(), [`${sha2}-42.part`]);
  assert.equal(s.gh.ranges.at(-1), '');
  s.gh.blob = () => false;
  s.installed(await s.run());
  assert.equal(s.read('.deploy-state/deployed').trim(), sha2);
});

test('a full disk stops before downloading, is not a failed commit and never starts a VM build', async t => {
  const s = await setup(t); s.conf('VM_BUILD_FALLBACK=1\n');
  for (let i = 0; i < 3; i++) {
    const r = await s.run({ FAKE_FREE_KB: '1000' });
    assert.equal(r.status, 1); assert.match(r.out, /Not enough free disk/);
  }
  assert.equal(s.gh.ranges.length, 0); assert.equal(s.read('.deploy-state/failed'), null); assert.doesNotMatch(s.dockerLog(), /build/);
  s.installed(await s.run());
});

test('a Docker load error keeps the verified file for the next run', async t => {
  const s = await setup(t);
  assert.notEqual((await s.run({ FAKE_LOAD: 'fail' })).status, 0);
  assert.equal(s.read('.deploy-state/failed'), null); assert.equal(s.partial().length, 1);
  s.installed(await s.run());
  assert.equal(s.gh.ranges.length, 1, 'nothing is downloaded twice');
});

const refuse = (req, res) => { res.writeHead(503); res.end(); return true; };

test('a stuck download alerts once and does not build on the VM unless that is turned on', async t => {
  const s = await setup(t); s.gh.blob = refuse;
  for (let i = 0; i < 4; i++) assert.equal((await s.run()).status, 0);
  assert.deepEqual(s.gh.pings, ['/hc/ping/fail']);
  assert.doesNotMatch(s.dockerLog(), /build/); assert.equal(s.read('.deploy-state/failed'), null);
});

test('with VM_BUILD_FALLBACK=1 a stuck commit is built on the VM', async t => {
  const s = await setup(t); s.conf('VM_BUILD_FALLBACK=1\n'); s.gh.blob = refuse;
  await s.run(); await s.run();
  assert.doesNotMatch(s.dockerLog(), /build/);
  const r = await s.run();
  s.installed(r); assert.match(r.out, /no progress in 2 runs.*dev sandbox is not refreshed/);
  assert.match(s.dockerLog(), /build --pull -t a2z-mcp:candidate/); assert.doesNotMatch(s.dockerLog(), /install-dev-sandbox/);
});

test('a failed fallback build is tried once, then the download goes on', async t => {
  const s = await setup(t); s.conf('VM_BUILD_FALLBACK=1\n'); s.gh.blob = refuse;
  await s.run(); await s.run();
  assert.notEqual((await s.run({ FAKE_BUILD: 'fail' })).status, 0);
  assert.equal(s.read('.deploy-state/failed'), null);
  await s.run();
  assert.equal(s.dockerLog().split('build --pull').length - 1, 1);
  s.gh.blob = () => false;
  s.installed(await s.run());
});

test('an unhealthy release still rolls back, is marked failed and leaves no partial file', async t => {
  const s = await setup(t); s.gh.healthy = false;
  const r = await s.run();
  assert.equal(r.status, 1); assert.match(r.out, /Restoring/);
  assert.equal(s.read('server/index.mjs'), 'old'); assert.equal(s.read('.env'), 'SECRET=keep\n');
  assert.equal(s.read('.deploy-state/failed').trim(), sha1);
  assert.equal(existsSync(s.downloads), false);
  assert.match((await s.run()).out, /failed before/);
});

});
