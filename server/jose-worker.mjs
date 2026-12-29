// Private Jose execution host. The listener is loopback-only and never serves a UI.
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createJoseDelegation } from '../netlify/functions/lib/jose-delegation.mjs';
import { createJoseWorkerActions } from '../netlify/functions/lib/jose-worker-actions.mjs';
import { createJoseWorkerIntelligence } from './jose-worker-intelligence.mjs';
import { createLocalInference } from '../netlify/functions/lib/jose-execution/local-inference.mjs';
import { validateArtifact } from '../netlify/functions/lib/jose-execution/platform-contracts.mjs';

const hash = x => createHash('sha256').update(x).digest();
const fail = (status, message) => Object.assign(new Error(message), { status });
const name = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(x);
const cap = (app, action, kind) => ({ app, action, kind });
const grant = (identity, c) => ({ identity, ...c, enabled: true, requiresApproval: false });

export function createJoseWorker({ env = process.env, fetchImpl = fetch, managed = false, donutWorkflows } = {}) {
  const token = env.JOSE_WORKER_TOKEN;
  const identity = env.JOSE_WORKER_ID;
  const scope = { organization: env.JOSE_WORKER_ORG, project: env.JOSE_WORKER_PROJECT, device: env.JOSE_WORKER_DEVICE };
  if (typeof token !== 'string' || token.length < 32 || !name(identity) ||
      !Object.values(scope).every(name) || scope.organization.toLowerCase() !== 'a2z' || !env.JOSE_WORKER_HOME)
    throw fail(400, 'Private A2Z worker configuration is required.');
  if (env.JOSE_WORKER_DESK_PERSON && env.JOSE_WORKER_DESK_PERSON !== identity)
    throw fail(400, 'Desk person must match the worker identity.');
  const tokenHash = hash(token);
  const actions = {
    verify: { capability: cap('jose', 'verify', 'read'), reasoning: 'zero-inference', retrySafe: true,
      async execute(input) {
        if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'expected') || !Object.hasOwn(input, 'actual') ||
            Object.keys(input).some(k => !['expected', 'actual'].includes(k))) throw fail(400, 'Invalid verification input.');
        return { matches: isDeepStrictEqual(input.expected, input.actual) };
      } }
  };
  if (donutWorkflows) {
    if (!['status', 'get', 'cancel'].every(k => typeof donutWorkflows[k] === 'function') ||
        !Object.keys(scope).every(k => donutWorkflows.scope?.[k] === scope[k]))
      throw fail(400, 'Invalid Donut workflow client.');
    actions.donut_status = { capability: cap('jose', 'donut_status', 'read'), reasoning: 'zero-inference', retrySafe: true,
      async execute(input, context) {
        if (input !== null) throw fail(400, 'Donut status takes no input.');
        const job = await donutWorkflows.status({ idempotencyKey: context.idempotencyKey, signal: context.signal });
        if (!job?.id) throw fail(502, 'Donut did not return a job.');
        try {
          const until = Date.now() + 60000;
          let current = job;
          while (['queued', 'running'].includes(current.state) && Date.now() < until) {
            await sleep(1000, undefined, { signal: context.signal });
            current = await donutWorkflows.get(job.id, { signal: context.signal });
            if (!current) throw fail(502, 'Donut job is unavailable.');
          }
          return current;
        } catch (error) {
          if (context.signal.aborted) {
            try { await donutWorkflows.cancel(job.id, { signal: AbortSignal.timeout(3000) }); } catch {}
          }
          throw error;
        }
      } };
  }
  if (env.JOSE_WORKER_DESK_PERSON) Object.assign(actions, createJoseWorkerActions({
    env, person: env.JOSE_WORKER_DESK_PERSON, fetchImpl
  }));
  let localInfer;
  if (env.JOSE_WORKER_OLLAMA_MODEL) {
    localInfer = createLocalInference({ model: env.JOSE_WORKER_OLLAMA_MODEL,
      origin: env.JOSE_WORKER_OLLAMA_URL, fetchImpl, training: env.JOSE_TRAINING === '1' });
    actions.analyze = { capability: cap('jose', 'analyze', 'read'), reasoning: 'strictly-local', retrySafe: true,
      async execute(input, context) {
        if (!input || Object.keys(input).some(k => !['messages', 'maxTokens'].includes(k)))
          throw fail(400, 'Invalid analysis input.');
        return context.infer({ messages: input.messages, maxTokens: input.maxTokens ?? 700 });
      } };
  }
  Object.assign(actions, createJoseWorkerIntelligence({ env, scope, local: Boolean(localInfer) }));
  const principal = { identity: { id: identity, role: 'member' }, scope,
    grants: [cap('jose', 'delegate', 'delegate'), ...Object.values(actions).map(a => a.capability)].map(c => grant(identity, c)) };
  const events = [];
  const api = createJoseDelegation({ home: env.JOSE_WORKER_HOME, actions, localInfer, leaseMs: 30000, allowDeep: () => env.JOSE_WORKER_ALLOW_DEEP === '1',
    authenticate: credential => typeof credential === 'string' && timingSafeEqual(hash(credential), tokenHash) ? principal : null,
    resolvePrincipal: ref => ref.identityId === identity ? principal : null,
    emit: e => { events.push(e); if (events.length > 256) events.shift(); } });
  let active = null, stopping = false;
  const wake = () => {
    if (stopping || active) return;
    active = (async () => { while (!stopping && await api.runNext('jose-local')) {} })()
      .catch(() => {}).finally(() => { active = null; });
  };
  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(body));
    };
    try {
      const host = req.headers.host || '';
      if (!/^127\.0\.0\.1(?::\d+)?$/.test(host) || req.headers.origin) throw fail(403, 'Denied.');
      const credential = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      api.describe(credential); // Authenticate before reading a body.
      const url = new URL(req.url, 'http://' + host);
      if (req.method === 'GET' && url.pathname === '/v1/capabilities')
        return reply(200, { version: 1, actions: api.describe(credential) });
      if (req.method === 'GET' && url.pathname === '/v1/events')
        return reply(200, { version: 1, events: [...events] });
      if (req.method === 'POST' && url.pathname === '/v1/jobs') {
        let size = 0, chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 131072) throw fail(413, 'Request too large.');
          chunks.push(chunk);
        }
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (input.mode === 'deep' && env.JOSE_WORKER_ALLOW_DEEP !== '1') throw fail(403, 'Deep mode is disabled.');
        const job = api.submit(credential, input);
        wake(); return reply(202, job);
      }
      const artifact = /^\/v1\/jobs\/([a-f0-9-]{36})\/artifact$/.exec(url.pathname);
      if (req.method === 'GET' && artifact) {
        const job = api.get(credential, artifact[1]);
        if (!job) throw fail(404, 'Job not found.');
        if (job.state !== 'succeeded') throw fail(409, 'Artifact is not ready.');
        const bytes = Buffer.from(JSON.stringify({ version: 1, jobId: job.id, results: job.results }));
        const metadata = validateArtifact({ id: job.id, owner: identity,
          sha256: hash(bytes).toString('hex'), size: bytes.length, mediaType: 'application/json' });
        if (url.searchParams.get('metadata') === '1') return reply(200, metadata);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="jose-' + job.id + '.json"',
          'x-content-type-options': 'nosniff' });
        res.end(bytes); return;
      }
      const match = /^\/v1\/jobs\/([a-f0-9-]{36})(?:\/(cancel|suspend|resume))?$/.exec(url.pathname);
      if (match && ((req.method === 'GET' && !match[2]) || (req.method === 'POST' && match[2]))) {
        const job = api[match[2] || 'get'](credential, match[1]);
        if (!job) throw fail(404, 'Job not found.');
        if (match[2] === 'resume') wake();
        if (req.method === 'GET' && url.searchParams.get('stream') === '1') {
          res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
          let last = '';
          const tick = () => {
            try {
              const current = api.get(credential, match[1]);
              if (!current) throw fail(404, 'Job not found.');
              const json = JSON.stringify(current);
              if (json !== last) { res.write(json + '\n'); last = json; }
              if (!['queued', 'running'].includes(current.state)) { clearInterval(timer); res.end(); }
            } catch {
              clearInterval(timer); res.end();
            }
          };
          const timer = setInterval(tick, 250);
          res.on('close', () => clearInterval(timer)); tick(); return;
        }
        return reply(200, job);
      }
      throw fail(404, 'Route not found.');
    } catch (e) {
      if (!res.headersSent) reply(Number.isInteger(e.status) ? e.status : e.code === 'permission_denied' ? 403 :
        e instanceof SyntaxError ? 400 : 400, { error: 'Request failed.', code: e.code || 'request_failed' });
      else res.end();
    }
  });
  server.requestTimeout = 15000;
  const timer = managed ? null : setInterval(wake, 1000); timer?.unref();
  return {
    // Host-only access for the authenticated Donut registry integration.
    delegation: api,
    scope: Object.freeze({ ...scope }),
    resolveDelegationScope(credential) {
      return typeof credential === 'string' && timingSafeEqual(hash(credential), tokenHash) ? { ...scope } : null;
    },
    async listen(port = 4317) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw fail(400, 'Invalid port.');
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      wake(); return server.address().port;
    },
    async close() {
      stopping = true; clearInterval(timer);
      if (server.listening) await new Promise(resolve => server.close(resolve));
      if (active) await active;
      api.close();
    }
  };
}
