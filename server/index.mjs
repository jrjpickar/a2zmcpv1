// A2Z MCP server for Docker and VM deploys (for example a Google Cloud e2-micro with the port on localhost only).
// It runs the same function handlers as Netlify: dashboard, JARVIS and the MCP endpoint (Streamable HTTP, JSON responses).
// Netlify deploys do not use this file.
//
// Env: MCP_AUTH_TOKEN (required, 16+ characters) protects /mcp with "Authorization: Bearer <token>".
//      MCP_URL_TOKEN=on also accepts POST /mcp/<token> for clients that cannot send headers. Off by default.
//      SUPABASE_URL + SUPABASE_KEY (or SUPABASE_SERVICE_ROLE_KEY) store JARVIS memory in Supabase, else DATA_DIR/jarvis on disk.
//      PORT (default 8080), HOST (default 127.0.0.1), DATA_DIR (default /data), SCHEDULER=off disables the 15 and 30 minute jobs.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { readFile, readdir } from 'node:fs/promises';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readBoundedBody } from './request-body.mjs';
import { clientAddress } from './client-address.mjs';
import { loadJoseVoiceIntegration } from './jose-integrations.mjs';

const env = process.env;
let privateVoice;
try { privateVoice = await loadJoseVoiceIntegration(env); }
catch {
  console.error('Private voice routing configuration is invalid.');
  const unavailable = async () => { throw new Error('Private voice is unavailable.'); };
  privateVoice = { transcribe: unavailable, synthesize: unavailable, reason: unavailable };
}

const token = env.MCP_AUTH_TOKEN?.trim() || '';
if (token.length < 16) {
  console.error('MCP_AUTH_TOKEN is missing or shorter than 16 characters. Set it in .env. Generate one with: openssl rand -hex 32');
  process.exit(1);
}
// The existing /mcp handler checks MCP_KEY. This server uses MCP_AUTH_TOKEN as that key so there is one MCP secret.
env.MCP_KEY = token;
if (!env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_KEY) env.SUPABASE_SERVICE_ROLE_KEY = env.SUPABASE_KEY;
const dataDir = env.DATA_DIR || '/data';
env.A2Z_STORE_DIR ||= join(dataDir, 'operations');

const { openJarvisStore, openRawJarvisStore, STORE_NAME, sharedStoreRequired } = await import('../netlify/functions/lib/jarvis-store.mjs');
const { dataSettings, dataStatus, isLocked, sealedStore } = await import('../netlify/functions/lib/data-seal.mjs');
const { convertLocalFiles } = await import('../netlify/functions/lib/data-convert.mjs');
const { OPERATIONS_STORE } = await import('../netlify/functions/lib/store.mjs');
const { withMemoryOutbox } = await import('../netlify/functions/lib/memory-outbox.mjs');
const { localKeyedStore } = await import('../netlify/functions/lib/local-store.mjs');
const { memoryStore: voiceMemory } = await import('../netlify/functions/lib/voice/state.mjs');
const voiceStore = voiceMemory();
const { classifyTopic } = await import('../netlify/functions/lib/classify-topic.mjs');
const { createJarvisHandler } = await import('../netlify/functions/jarvis.mjs');
const { createJarvisMemoryHandler } = await import('../netlify/functions/jarvis-memory.mjs');
const { createExecuteHandler } = await import('../netlify/functions/jarvis-execute.mjs');
const { createInstructionsHandler } = await import('../netlify/functions/jarvis-instructions.mjs');
const { verifiedDashboardAccess, donutKey, adminCookies, marketplaceIdentity } = await import('../netlify/functions/lib/dashboard-auth.mjs');
const { guessingBlocked, wrongKey } = await import('../netlify/functions/lib/auth-limit.mjs');
const { clearPersonSession, isPersonKey, signInWithKey } = await import('../netlify/functions/lib/person-session.mjs');
const { clearAdminSession } = await import('../netlify/functions/lib/admin-session.mjs');
const { loginPage } = await import('./login-page.mjs');
const { startSlackSocket } = await import('./slack-socket.mjs');
const { createAdminSessionHandler } = await import('../netlify/functions/admin-session.mjs');
const { reindexIntel } = await import('../netlify/functions/intel-index-scheduled.mjs');
const { createIntelHandler } = await import('../netlify/functions/intel.mjs');
const { createIntelWorker } = await import('../netlify/functions/intel-worker-background.mjs');
const { postReview } = await import('../netlify/functions/jose-review-scheduled.mjs');
const { runMetricRollup } = await import('../netlify/functions/metric-rollup-scheduled.mjs');
const { createDevRunner } = await import('./dev-runner.mjs');
const { mailSettings, syncMailbox } = await import('../netlify/functions/lib/jarvis-mail.mjs');

const supabase = Boolean(env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
// The VM's own files follow the encryption setting at each start, before anything else uses them.
try {
  dataSettings(env);
  const counts = [[join(dataDir, 'jarvis'), STORE_NAME], [join(dataDir, 'jarvis-outbox'), STORE_NAME], [env.A2Z_STORE_DIR, OPERATIONS_STORE]]
    .map(([directory, store]) => convertLocalFiles(directory, { env, store }));
  const sum = name => counts.reduce((total, row) => total + row[name], 0);
  if (sum('changed') || sum('locked') || sum('damaged')) console.log('Local data files: changed ' + sum('changed') + ', locked ' + sum('locked') + ', damaged ' + sum('damaged'));
} catch (error) { console.error(isLocked(error) ? error.message : 'Local data files could not be checked.'); }
// Encryption sits outside the outbox, so the queue and the mirror on disk hold only what Supabase would hold.
const sealed = inner => sealedStore(inner, { store: STORE_NAME, env });
const localJarvis = supabase || sharedStoreRequired(env) ? null : sealed(localKeyedStore(join(dataDir, 'jarvis')));
const sharedJarvis = supabase
  ? sealed(withMemoryOutbox(await openRawJarvisStore(env), localKeyedStore(join(dataDir, 'jarvis-outbox')))) : null;
let dataLocked = false;
const checkDataKey = async () => {
  try { await (sharedJarvis || localJarvis).verifyKey(); dataLocked = false; }
  catch (error) { if (isLocked(error)) { if (!dataLocked) console.error(error.message); dataLocked = true; } }
};
// Without a data key the start does not wait for storage, as before.
if (dataStatus(env).encryption === 'off') void checkDataKey();
else await checkDataKey();
const openStore = async () => {
  if (!sharedJarvis && !localJarvis) throw new Error('A2Z JARVIS Supabase storage is required.');
  return sharedJarvis || localJarvis;
};
const requiredSharedMemory = sharedStoreRequired(env);
if (requiredSharedMemory && !sharedJarvis) console.error('Required Supabase memory is unconfigured.');

// Every Netlify function with a path becomes a route. JARVIS handlers get the server's store.
const functionsDir = new URL('../netlify/functions/', import.meta.url);
const routes = {};
const scheduled = {};
for (const file of (await readdir(functionsDir)).filter(name => name.endsWith('.mjs')).sort()) {
  const mod = await import(new URL(file, functionsDir));
  if (mod.config?.path) routes[mod.config.path] = mod.default;
  if (mod.config?.schedule) scheduled[file] = mod.default;
}
routes['/api/admin-session'] = createAdminSessionHandler({ env, openStore });
routes['/api/jarvis'] = createJarvisHandler({ openStore, classifier: classifyTopic });
routes['/api/jarvis-memory'] = createJarvisMemoryHandler({ openStore, classifier: classifyTopic });
routes['/api/jarvis-execute'] = createExecuteHandler({ openStore });
routes['/api/jarvis-instructions'] = createInstructionsHandler({ openStore });
const intelWorker = createIntelWorker({ env, openStore });
routes['/api/intel'] = createIntelHandler({ env, openStore, dispatch: async body => {
  void intelWorker(JSON.parse(body)).catch(() => console.error('Intel background job failed.'));
} });
const bodyLimits = { '/api/intel': 3 * 1048576, '/api/ask': 550000, '/api/jarvis': 16384, '/api/jarvis-memory': 8192, '/api/jarvis-execute': 16384, '/mcp': 16384, '/mcp/jose': 16384,
  '/api/donut/release': 4_000_000 };

// Same response headers as netlify.toml.
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; frame-src 'self' https://a2z-mcp.tail24a93f.ts.net; object-src 'none'; base-uri 'none'; form-action 'self'; script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/; worker-src 'self' blob:; connect-src 'self' https://jesse2.tail24a93f.ts.net https://estimatorpc.tail24a93f.ts.net https://jesses-imac.tail24a93f.ts.net https://huggingface.co https://cdn-lfs.huggingface.co https://*.hf.co https://*.xethub.hf.co https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/; style-src 'self'; media-src 'self' blob:; frame-ancestors 'self' https://a2zmcpv1.netlify.app https://app.gohighlevel.com https://app.leadconnectorhq.com",
};
const types = { html: 'text/html; charset=utf-8', js: 'application/javascript', mjs: 'application/javascript', css: 'text/css', webmanifest: 'application/manifest+json', png: 'image/png' };
// Every top-level file in public/ with a known type, read once at startup, so new modules are never left out.
const staticFiles = new Set((await readdir(new URL('../public/', import.meta.url), { withFileTypes: true }))
  .filter(entry => entry.isFile() && /^[\w.-]+$/.test(entry.name) && Object.hasOwn(types, entry.name.split('.').pop())).map(entry => entry.name));
staticFiles.add('vendor/kokoro.web.js');
const started = Date.now();
const digest = value => createHash('sha256').update(value).digest();
const tokenMatches = value => timingSafeEqual(digest(value), digest(token));

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...securityHeaders, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function readRequestBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const sessionAge = 8 * 60 * 60, rememberAge = 30 * 86400;
const sessionName = '__Host-a2z-session';
const loginAttempts = new Map();
function checkLoginLimit(headers, remoteAddress) {
  const address = clientAddress(remoteAddress, headers, env);
  const now = Date.now();
  const attempt = loginAttempts.get(address);
  if (attempt && attempt.until > now) {
    if (attempt.count >= 20) return false;
    attempt.count++;
  } else {
    loginAttempts.delete(address);
    if (loginAttempts.size >= 500) loginAttempts.delete(loginAttempts.keys().next().value);
    loginAttempts.set(address, { count: 1, until: now + 60000 });
  }
  return true;
}
const mcpIngress = new Map();
let mcpReading = 0;
function admitMcpIngress(req, res) {
  const address = clientAddress(req.socket.remoteAddress, req.headers, env);
  const now = Date.now();
  let entry = mcpIngress.get(address);
  if (!entry || now >= entry.until) {
    if (!entry && mcpIngress.size >= 1024) {
      for (const [key, value] of mcpIngress) if (!value.active && now >= value.until) mcpIngress.delete(key);
      if (mcpIngress.size >= 1024) return false;
    }
    entry = { until: now + 60000, calls: 0, active: entry?.active || 0 };
    mcpIngress.set(address, entry);
  }
  if (entry.calls >= 240 || entry.active >= 24 || mcpReading >= 48) return false;
  entry.calls++;
  entry.active++;
  mcpReading++;
  let finished = false;
  const release = () => { if (!finished) { finished = true; mcpIngress.get(address).active--; mcpReading--; } };
  res.once('finish', release);
  res.once('close', release);
  return true;
}
// Two kinds of browser session: the shared dashboard key and the owner key (DONUT_KEY). Each cookie is signed with its own key.
const sessionSecret = kind => (kind === 'donut' ? donutKey(env) || '' : (env.DASHBOARD_KEY || '').length >= 16 ? env.DASHBOARD_KEY : '');
const sessionSignature = (expires, kind = 'dashboard') => createHmac('sha256', token).update(kind + ':' + digest(sessionSecret(kind)).toString('hex') + ':' + expires).digest('base64url');

// Returns 'dashboard', 'donut' or false.
function hasSession(headers) {
  const cookie = (headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(sessionName + '='));
  const match = /^(\d{10})\.([\w-]{43})$/.exec(cookie?.slice(sessionName.length + 1) || '');
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  return ['dashboard', 'donut'].find(kind => sessionSecret(kind) && timingSafeEqual(digest(match[2]), digest(sessionSignature(match[1], kind)))) || false;
}

async function handle(req, res) {
  // Only this host reaches the port (compose binds 127.0.0.1), so a forwarded scheme from a local proxy is trusted.
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return send(res, 400, 'Invalid request path.');
  const url = new URL(req.url, proto + '://' + (req.headers.host || 'localhost'));
  let path = url.pathname;
  const headers = { ...req.headers };
  // The address for the wrong-key limit (lib/auth-limit.mjs). Set here, so a caller cannot send its own.
  headers['x-nf-client-connection-ip'] = headers['cf-connecting-ip'] || headers['x-forwarded-for']?.split(',').at(-1)?.trim() || req.socket.remoteAddress || 'unknown';

  if (path === '/health') {
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, '', { Allow: 'GET, HEAD' });
    const degraded = dataLocked || requiredSharedMemory && (!sharedJarvis || sharedJarvis.degraded);
    return send(res, degraded ? 503 : 200, req.method === 'HEAD' ? '' : JSON.stringify({
      status: degraded ? 'degraded' : 'ok', memory: supabase ? 'supabase' : 'local', service: 'a2z-mcp', uptimeSeconds: Math.round((Date.now() - started) / 1000),
      storage: supabase ? 'supabase' : 'local', time: new Date().toISOString(), ...dataStatus(env), ...(dataLocked && { encryption: 'locked' }),
    }), { 'Content-Type': 'application/json' });
  }

  const isSecure = url.protocol === 'https:';
  const session = isSecure && hasSession(headers);
  if (path === '/login' && req.method === 'POST') {
    const sameOrigin = headers.origin === url.origin ||
      (headers.origin === 'null' && headers['sec-fetch-site'] === 'same-origin');
    if (!isSecure || !sameOrigin) return send(res, 403, 'Sign in requires same-origin HTTPS.');
    if (!checkLoginLimit(headers, req.socket.remoteAddress)) return send(res, 429, loginPage('Too many tries. Wait a minute, then try again.'), { 'Content-Type': types.html, 'Retry-After': '60' });
    const body = await readRequestBody(req, 2048);
    if (!body) return send(res, 413, 'Request too large.');
    const form = new URLSearchParams(body.toString()), key = (form.get('key') || '').trim();
    if (isPersonKey(key)) {
      const result = await signInWithKey(key, { env, openStore, remember: form.get('remember') === '1', identify: marketplaceIdentity });
      if (result.error) return send(res, result.status, loginPage(result.error), { 'Content-Type': types.html });
      return send(res, 303, '', { Location: '/', 'Set-Cookie': [result.cookie, sessionName + '=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax', clearAdminSession()] });
    }
    const kind = ['dashboard', 'donut'].find(name => sessionSecret(name) && timingSafeEqual(digest(key), digest(sessionSecret(name))));
    if (!kind) return send(res, 401, loginPage('That key did not work. Copy the whole key and try again.'), { 'Content-Type': types.html });
    const age = form.get('remember') === '1' ? rememberAge : sessionAge;
    const expires = Math.floor(Date.now() / 1000) + age;
    return send(res, 303, '', {
      Location: '/',
      'Set-Cookie': [sessionName + '=' + expires + '.' + sessionSignature(expires, kind) + '; Max-Age=' + age + '; Path=/; Secure; HttpOnly; SameSite=Lax', clearPersonSession()],
    });
  }
  if (path === '/logout' && req.method === 'POST') {
    if (!isSecure || headers.origin !== url.origin) return send(res, 403, 'Sign out requires same-origin HTTPS.');
    return send(res, 204, '', { 'Set-Cookie': [sessionName + '=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax', clearPersonSession()] });
  }

  // Existing signed callbacks and token-based integrations authenticate in their handlers.
  const voiceAsset = /^\/(?:voice(?:-launch|-vad)?\.(?:js|html|css)|voice-(?:noise|chunks|browser|endpoint|tailnet|switch)\.mjs|call-page\.mjs|login\.mjs|styles\.css|app\.webmanifest|app-icon-\d+\.png|kokoro-(?:tts|worker)\.mjs|vendor\/kokoro\.web\.js)$/.test(path);
  // The HighLevel Custom Page loads before it can sign in, so the page shell and its code are public once HighLevel sign-in is set up
  // (as they are on Netlify). They hold no data or keys. Every data route still needs a session.
  const frameShell = ['GET', 'HEAD'].includes(req.method) && Boolean(env.GHL_APP_SHARED_SECRET) && (env.GHL_SESSION_SECRET || '').length >= 32 &&
    (path === '/' ? url.searchParams.get('highlevel') === '1' : path !== '/index.html' && staticFiles.has(path.slice(1)));
  const protocolRoute = frameShell || path === '/ready' || voiceAsset || ['/admin-link.html', '/admin-link.mjs', '/admin-link.css', '/api/admin-session'].includes(path) || path === '/mcp' || path.startsWith('/mcp/') ||
    ['/api/highlevel/session', '/api/highlevel/install', '/api/slack/events', '/api/slack/voice', '/api/voice', '/api/donut/release', '/connect-slack', '/api/calls/bridge'].includes(path) ||
    (path === '/api/ask' && Boolean(headers['x-a2z-voice']));
  if (session) {
    if (!headers['x-a2z-session']) headers['x-a2z-key'] = session === 'donut' ? env.DONUT_KEY : env.DASHBOARD_KEY;
    if (!['GET', 'HEAD'].includes(req.method) && headers.origin !== url.origin) return send(res, 403, 'Origin rejected.');
  } else if (!protocolRoute && !await verifiedDashboardAccess(new Request(url, { headers }), env, openStore)) {
    if ((path === '/' || path === '/index.html') && ['GET', 'HEAD'].includes(req.method)) {
      return send(res, 401, req.method === 'HEAD' ? '' : loginPage(), { 'Content-Type': types.html });
    }
    return send(res, 401, JSON.stringify({ error: 'Sign in required.' }), {
      'Content-Type': 'application/json', 'X-A2Z-Login': 'required',
    });
  }

  // Optional token-in-URL form for connectors that cannot send an Authorization header.
  const urlToken = /^\/mcp\/([A-Za-z0-9._~-]{16,200})$/.exec(path);
  if (urlToken) {
    const caller = { headers: new Headers({ 'x-nf-client-connection-ip': headers['x-nf-client-connection-ip'] }) };
    if (guessingBlocked(caller)) return send(res, 429, JSON.stringify({ error: 'Too many wrong keys. Try again in a minute.' }), { 'Content-Type': 'application/json', 'Retry-After': '60' });
    const good = env.MCP_URL_TOKEN === 'on' && tokenMatches(urlToken[1]);
    if (!good) wrongKey(caller, urlToken[1]);
    if (!good) return send(res, 401, JSON.stringify({ error: 'Unauthorized' }), { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
    headers.authorization = 'Bearer ' + token;
    path = '/mcp';
  }

  if ((path === '/mcp' || path === '/mcp/jose') && !admitMcpIngress(req, res)) return send(res, 429, JSON.stringify({ error: 'MCP request limit reached' }), { 'Content-Type': 'application/json', 'Retry-After': '5' });
  if (path === '/api/slack/events' && env.SLACK_APP_TOKEN) return send(res, 404, '');
  const fn = routes[path];
  if (fn) {
    let body;
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (path === '/mcp' || path === '/mcp/jose') {
        const configured = Number(env.MCP_BODY_TIMEOUT_MS);
        const timeout = Number.isInteger(configured) && configured > 0 ? Math.min(configured, 30000) : 10000;
        try { body = await readBoundedBody(req, bodyLimits[path] || 16384, timeout); }
        catch (error) {
          return send(res, error.status || 400, JSON.stringify({ error: error.message }), { 'Content-Type': 'application/json', Connection: 'close' });
        }
      } else body = await readRequestBody(req, bodyLimits[path] || 65536);
    }
    if (body === null) return send(res, 413, JSON.stringify({ error: 'Request body exceeds the size limit.' }), { 'Content-Type': 'application/json' });
    url.pathname = path;
    const controller = new AbortController();
    req.once('aborted', () => controller.abort());
    res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    const request = new Request(url, { method: req.method, headers, body, signal: controller.signal });
    const response = await fn(request, {
      openStore, privateVoice,
      ...((path === '/api/voice' || (path === '/api/ask' && headers['x-a2z-voice'])) && { store: voiceStore }),
    });
    // Streamed voice turns (application/x-ndjson) go out as they are produced. Everything else is sent whole.
    if (response.body && response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
      res.writeHead(response.status, { ...securityHeaders, ...Object.fromEntries(response.headers), 'X-Accel-Buffering': 'no' });
      const reader = response.body.getReader();
      res.on('close', () => { void reader.cancel().catch(() => {}); });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(value)) await new Promise(resolve => res.once('drain', resolve));
      }
      return res.end();
    }
    const out = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, {
      ...securityHeaders, ...Object.fromEntries(response.headers),
      ...(response.headers.getSetCookie().length > 1 && { 'set-cookie': response.headers.getSetCookie() }), // one line each, never joined
      // The live feed carries the shared mailbox, so a browser signed in as a person polls /api/mail instead.
      ...(path === '/api/metrics' && session && !headers['x-a2z-session'] && !Object.values(adminCookies(request, env)).some(cookie => cookie?.slackUserId) ? { 'X-A2Z-Live': 'websocket' } : {}),
    });
    return res.end(req.method === 'HEAD' ? undefined : out);
  }

  if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, '', { Allow: 'GET, HEAD' });
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (!staticFiles.has(name)) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  const file = await readFile(new URL('../public/' + name, import.meta.url));
  // Scope isolation to the standalone voice page and its worker. Dashboard embeds retain their policy.
  // Credentialless permits public model/WASM assets; browsers without it safely keep single-thread WASM.
  const isolation = ['voice.html', 'kokoro-worker.mjs'].includes(name) ? {
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless',
    // ONNX imports its runtime through a generated blob module inside the speech worker.
    'Content-Security-Policy': securityHeaders['Content-Security-Policy'].replace("script-src 'self' ", "script-src 'self' blob: "),
  } : {};
  return send(res, 200, req.method === 'HEAD' ? '' : file, { 'Content-Type': types[name.split('.').pop()], ...isolation });
}

const pathForLog = url => url.split('?')[0].replace(/^\/mcp\/.+$/, '/mcp/***');
const server = http.createServer((req, res) => {
  const begin = Date.now();
  handle(req, res).catch(error => {
    console.error('Request failed', req.method, pathForLog(req.url), error.message);
    if (!res.headersSent) send(res, 500, JSON.stringify({ error: 'Server error' }), { 'Content-Type': 'application/json' });
    else res.end();
  }).finally(() => {
    // Paths only. No query strings, headers or bodies in logs. Token URLs are masked.
    if (req.url !== '/health') console.log(new Date().toISOString(), req.method, pathForLog(req.url), res.statusCode, Date.now() - begin + 'ms');
  });
});
server.requestTimeout = 60000;
server.headersTimeout = 20000;

const live = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
const subscribers = new Map();
let liveTimer, mailUpdate, latestMail;
function sendMail(socket, client, snapshot) {
  if (client.fingerprint === snapshot.fingerprint || socket.readyState !== 1) return;
  socket.send(snapshot.event);
  client.fingerprint = snapshot.fingerprint;
}
function tickMail() {
  if (mailUpdate || !subscribers.size) return;
  mailUpdate = (async () => {
    const response = await routes['/api/mail'](new Request('http://localhost/api/mail', {
      headers: { 'x-a2z-key': env.DASHBOARD_KEY },
    }));
    const mail = await response.json();
    const fingerprint = JSON.stringify([mail.status, mail.stats, mail.arrivalSequence]);
    const event = JSON.stringify({ type: 'mail', mail });
    latestMail = { fingerprint, event, at: Date.now() };
    for (const [socket, client] of subscribers) {
      if (!hasSession(client.headers)) { socket.close(1008, 'Session expired'); continue; }
      if ((client.pingAt && Date.now() - client.pingAt >= 25000) || socket.bufferedAmount > 65536) { socket.terminate(); continue; }
      if (socket.readyState !== 1) continue;
      if (!client.pingAt) {
        client.pingAt = Date.now();
        socket.ping();
      }
      sendMail(socket, client, latestMail);
    }
  })().catch(error => console.error('Live mail refresh failed', error.message)).finally(() => { mailUpdate = null; });
}

server.on('upgrade', (request, socket, head) => {
  const host = request.headers.host;
  const allowed = host && request.url === '/live' && request.headers['x-forwarded-proto'] === 'https' &&
    request.headers.origin === 'https://' + host && hasSession(request.headers);
  if (!allowed || subscribers.size >= 100) {
    socket.end('HTTP/1.1 ' + (allowed ? '503 Service Unavailable' : '401 Unauthorized') + '\r\nConnection: close\r\n\r\n');
    return;
  }
  live.handleUpgrade(request, socket, head, client => {
    const state = { headers: request.headers, pingAt: null };
    subscribers.set(client, state);
    client.on('error', () => client.terminate());
    client.on('pong', () => { state.pingAt = null; });
    client.on('close', () => {
      subscribers.delete(client);
      if (!subscribers.size) {
        clearInterval(liveTimer);
        liveTimer = null;
      }
    });
    liveTimer ||= setInterval(tickMail, 30000);
    if (latestMail && Date.now() - latestMail.at < 30000) sendMail(client, state, latestMail);
    else tickMail();
  });
});

// The two Netlify scheduled jobs, run in process.
const timers = [];
if (env.RUN_SCHEDULES_ON === 'vm' && env.SCHEDULER !== 'off') {
  let rollupDay = '';
  timers.push(setInterval(async () => {
    const day = new Date().toISOString().slice(0, 10);
    if (day === rollupDay) return;
    rollupDay = day;
    try { await runMetricRollup({ env, openStore: () => openJarvisStore(env), by: 'vm' }); }
    catch { rollupDay = ''; console.error('Metric rollup failed.'); }
  }, 60000));
}
if (sharedJarvis) timers.push(setInterval(() => void sharedJarvis.flush(), 30000));
timers.push(setInterval(() => void checkDataKey(), 300000));
if (env.SCHEDULER !== 'off') {
  const every = (minutes, job, label) => {
    let running = false;
    timers.push(setInterval(async () => {
      if (running) return;
      running = true;
      try { await job(); }
      catch (error) { console.log(label + ' failed', error.message); }
      finally { running = false; }
    }, minutes * 60000));
  };
  if (scheduled['alerts-scheduled.mjs']) every(15, () => scheduled['alerts-scheduled.mjs'](), 'Alert check');
  if (env.RUN_SCHEDULES_ON === 'vm') every(10, async () => {
    const at = new Date();
    if (at.getUTCDay() === 1 && at.getUTCHours() === 15) await postReview({ env, openStore });
  }, 'Jose review');
  every(30, async () => {
    if (!mailSettings(env).enabled) return;
    const snapshot = await syncMailbox({ env, store: await openStore() });
    console.log('JARVIS mail sync', snapshot.messages.length, 'messages');
  }, 'JARVIS mail sync');
}

if (env.INTEL_WORKER_ON === 'vm') {
  let working = false;
  let lastSync = '';
  const pollIntel = async () => {
    if (working) return;
    working = true;
    try {
      await intelWorker({ queued: true });
      const day = new Date().toISOString().slice(0, 10);
      if (lastSync !== day) {
        lastSync = day;
        await reindexIntel({ env, openStore: sharedJarvis ? () => openJarvisStore(env) : openStore, by: 'vm' });
      }
    } catch { console.error('Intel queue poll failed.'); }
    finally { working = false; }
  };
  timers.push(setInterval(pollIntel, 30000));
}
const devRunner = createDevRunner({ env, openStore });
if (env.DEV_RUNNER === '1') {
  timers.push(setInterval(() => {
    void devRunner.tick().catch(() => console.error('Development queue poll failed.'));
  }, 15000));
}
const stopSlack = startSlackSocket({
  env, openStore, jarvis: routes['/api/jarvis'], memory: routes['/api/jarvis-memory'], execute: routes['/api/jarvis-execute'],
});
const { startReportWarmer } = await import('../netlify/functions/lib/report-warmer.mjs');
const stopWarmer = startReportWarmer(env);
const port = Number(env.PORT || 8080);
server.listen(port, env.HOST || '127.0.0.1', () => {
  console.log('A2Z MCP server on port ' + port + ' · storage ' + (supabase ? 'supabase' : 'local disk') + ' · routes ' + Object.keys(routes).length +
    ' · URL token ' + (env.MCP_URL_TOKEN === 'on' ? 'on' : 'off') + ' · data ' + (env.DATA_MODE === 'sample' ? 'sample' : 'live'));
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stopSlack();
    stopWarmer();
    timers.forEach(clearInterval);
    clearInterval(liveTimer);
    for (const socket of subscribers.keys()) socket.terminate();
    live.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
