// Version 1 adapter for Donut's worker coordinator. Transport, credentials and
// the scoped Jose delegation service are supplied by the trusted host.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertNoSecret } from './jose-execution/secretguard.mjs';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
const ACTION = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(x));
const validName = x => typeof x === 'string' && NAME.test(x);
const error = code => Object.assign(new Error('Worker registry operation failed.'), { code });
const requireValue = (condition, code = 'invalid_config') => { if (!condition) throw error(code); };
const scopeKeys = ['organization', 'project', 'device'];
const sameScope = (a, b) => record(a) && Object.keys(a).length === 3 && scopeKeys.every(k => a[k] === b[k]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;

// Fail closed on sensitive keys or secret-like values. The coordinator receives
// only the result, never host errors, credentials, prompts or execution traces.
function cleanResult(value) {
  const check = (v, depth) => {
    requireValue(depth <= 20, 'unsafe_result');
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return;
    if (Array.isArray(v)) { for (const item of v) check(item, depth + 1); return; }
    requireValue(record(v), 'unsafe_result');
    for (const [k, item] of Object.entries(v)) {
      requireValue(!/^(?:password|passwd|passcode|secret|api[_-]?key|(?:access|refresh)[_-]?token|authorization|credential|token)$/i.test(k), 'unsafe_result');
      check(item, depth + 1);
    }
  };
  check(value, 0);
  const json = JSON.stringify(value);
  requireValue(Buffer.byteLength(json) <= 32768, 'unsafe_result');
  assertNoSecret(json);
  return JSON.parse(json);
}

// The host must retain Jose's durable idempotency store across worker restarts.
// coordinatorId identifies the authority lifetime and must be shared by its
// workers. Donut job IDs restart at job-1 after an authority restart. A job
// id and scope map to the same submission key after a lost lease. All coordinator calls carry the current fence where required.
export async function createJoseWorkerRegistry({
  coordinator, coordinatorId, workerId, workerCredential, delegation, delegationCredential,
  scope, actions, resolveDelegationScope, pollMs = 1000, operationMs = 5000, maxRunMs = 120000
} = {}) {
  requireValue(validName(coordinatorId) && validName(workerId) && record(scope) && Object.keys(scope).length === 3 &&
    scopeKeys.every(k => validName(scope[k])) && Array.isArray(actions) && actions.length > 0 &&
    actions.length <= 128 && new Set(actions).size === actions.length &&
    actions.every(a => typeof a === 'string' && ACTION.test(a) && a.toLowerCase() !== 'delegate'));
  requireValue(coordinator && ['register', 'heartbeat', 'claim', 'renew', 'complete', 'fail'].every(k => typeof coordinator[k] === 'function') &&
    delegation && ['describe', 'submit', 'get', 'cancel'].every(k => typeof delegation[k] === 'function') &&
    workerCredential != null && delegationCredential != null && typeof resolveDelegationScope === 'function');
  requireValue(bounded(pollMs, 30000) && bounded(operationMs, 30000) && bounded(maxRunMs, 600000));
  const ownScope = Object.freeze(Object.fromEntries(scopeKeys.map(k => [k, scope[k]])));
  const call = async fn => {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(error('operation_timeout')); }, operationMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  // This resolver must derive scope from the host's authenticated credential policy.
  const credentialScope = await call(signal => resolveDelegationScope(delegationCredential, { signal }));
  requireValue(sameScope(credentialScope, ownScope), 'scope_denied');
  const descriptions = await call(signal => delegation.describe(delegationCredential, { signal }));
  requireValue(Array.isArray(descriptions), 'invalid_description');
  const allowed = new Set(actions);
  for (const action of allowed) {
    const matches = descriptions.filter(d => d?.action === action);
    requireValue(matches.length === 1 && matches[0].capability?.kind !== 'delegate' &&
      ['read', 'write', 'voice', 'artifact'].includes(matches[0].capability?.kind) &&
      matches[0].capability?.action?.toLowerCase() !== 'delegate', 'scope_denied');
  }
  const capabilities = [...allowed].sort().map(a => 'jose:' + a);
  const coord = (method, ...args) => call(signal => coordinator[method](workerId, workerCredential, ...args, { signal }));
  await coord('register', capabilities);
  let active = false;

  function requestOf(claim) {
    requireValue(record(claim) && validName(claim.id) && record(claim.lease) &&
      claim.lease.workerId === workerId && bounded(claim.lease.fence, Number.MAX_SAFE_INTEGER) &&
      Number.isSafeInteger(claim.lease.expiresAt) && Array.isArray(claim.requires) &&
      claim.requires.length === 1 && record(claim.payload), 'invalid_job');
    const p = claim.payload;
    requireValue(Object.keys(p).every(k => ['version', 'scope', 'action', 'input', 'objective', 'acceptanceCriteria', 'mode', 'budget'].includes(k)) &&
      p.version === 1 && sameScope(p.scope, ownScope) && allowed.has(p.action) &&
      claim.requires[0] === 'jose:' + p.action, 'invalid_job');
    // Jose validates the action, objective, criteria, budget and permissions again.
    const { version, scope: ignored, ...request } = p;
    const serialized = JSON.stringify(request);
    requireValue(Buffer.byteLength(serialized) <= 131072, 'invalid_job');
    assertNoSecret(serialized);
    return { ...request, idempotencyKey: 'registry-' + hash([coordinatorId, ownScope, claim.id]) };
  }
  async function runOnce({ signal } = {}) {
    if (active) return { state: 'busy' };
    if (signal?.aborted) return { state: 'stopped' };
    active = true;
    let claim, request, job;
    const start = Date.now();
    try {
      const currentScope = await call(s => resolveDelegationScope(delegationCredential, { signal: s }));
      requireValue(sameScope(currentScope, ownScope), 'scope_denied');
      await coord('heartbeat');
      claim = await coord('claim');
      if (!claim) return { state: 'idle' };
      try { request = requestOf(claim); }
      catch {
        // Only a valid owned lease may be acknowledged.
        if (validName(claim?.id) && claim?.lease?.workerId === workerId && bounded(claim.lease.fence, Number.MAX_SAFE_INTEGER)) {
          await coord('complete', claim.id, claim.lease.fence, { version: 1, state: 'rejected', code: 'invalid_job' });
        }
        return { state: 'rejected' };
      }
      const fence = claim.lease.fence;
      await coord('renew', claim.id, fence);
      if (signal?.aborted) {
        await coord('complete', claim.id, fence, { version: 1, state: 'cancelled' });
        return { state: 'cancelled' };
      }
      job = await call(s => delegation.submit(delegationCredential, request, { signal: s }));
      requireValue(validName(job?.id), 'invalid_response');
      while (true) {
        await coord('heartbeat');
        await coord('renew', claim.id, fence);
        if (signal?.aborted || Date.now() - start >= maxRunMs) {
          const cancelled = await call(s => delegation.cancel(delegationCredential, job.id, { signal: s }));
          const state = cancelled?.state === 'cancelled' ? 'cancelled' : 'cancel_requested';
          await coord('complete', claim.id, fence, { version: 1, state });
          return { state };
        }
        const current = await call(s => delegation.get(delegationCredential, job.id, { signal: s }));
        requireValue(current && current.id === job.id, 'invalid_response');
        if (['succeeded', 'failed', 'cancelled', 'uncertain', 'suspended'].includes(current.state)) {
          let result = { version: 1, state: current.state === 'succeeded' ? 'completed' : current.state };
          if (current.state === 'succeeded') {
            try { result.results = cleanResult(current.results ?? []); }
            catch { result = { version: 1, state: 'rejected', code: 'unsafe_result' }; }
          }
          await coord('complete', claim.id, fence, result);
          return { state: result.state };
        }
        requireValue(['queued', 'running'].includes(current.state), 'invalid_response');
        try { await sleep(Math.min(pollMs, Math.max(1, maxRunMs - (Date.now() - start))), undefined, { signal }); }
        catch (e) { if (!signal?.aborted) throw e; }
      }
    } catch (e) {
      // Never acknowledge or cancel a job after losing its fence. A subsequent
      // claim uses the same Jose idempotency key to recover the submission.
      if (['lease_lost', 'worker_unhealthy', 'not_registered'].includes(e?.code)) return { state: 'lease_lost' };
      if (claim && request) {
        try { await coord('fail', claim.id, claim.lease.fence); } catch {}
      }
      return { state: 'unavailable' };
    } finally { active = false; }
  }
  return Object.freeze({ version: 1, capabilities: Object.freeze([...capabilities]), runOnce });
}
