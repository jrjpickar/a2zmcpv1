// Restricted client for Donut's platform-service request contract.
// The host must authenticate transport and policy against the same principal.
import { createHash } from 'node:crypto';
import { assertNoSecret } from './jose-execution/secretguard.mjs';

const denied = () => Object.assign(new Error('Donut workflow is not authorized.'), { code: 'permission_denied' });
const scopeKeys = ['organization', 'project', 'device'];
const valid = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
export function createJoseDonutWorkflows({ scope, authorize, request } = {}) {
  if (!scope || !scopeKeys.every(k => valid(scope[k])) || scope.organization !== 'a2z' ||
      typeof authorize !== 'function' || typeof request !== 'function') throw denied();
  const bound = Object.freeze(Object.fromEntries(scopeKeys.map(k => [k, scope[k]])));
  // A restarted host must resubmit the same idempotency key to recover ownership.
  const owned = new Map();
  let pending = 0;
  async function call(fn, parent) {
    const timeout = AbortSignal.timeout(5000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    signal.throwIfAborted();
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(denied());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([Promise.resolve().then(() => {
        signal.throwIfAborted(); return fn(signal);
      }), aborted]);
    } finally { signal.removeEventListener('abort', onAbort); }
  }
  const validJob = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
  function view(job) {
    if (!validJob(job?.id) || !['queued', 'running', 'succeeded', 'failed', 'cancelled', 'uncertain', 'suspended'].includes(job.state))
      throw denied();
    const result = { id: job.id, state: job.state };
    if (job.state === 'succeeded' && Array.isArray(job.results)) {
      const json = JSON.stringify(job.results);
      if (Buffer.byteLength(json) > 32768) throw denied();
      assertNoSecret(json);
      result.results = JSON.parse(json);
    }
    return result;
  }
  async function check(signal) {
    signal?.throwIfAborted();
    const grant = await call(s => authorize({ scope: bound, action: 'system.status', mode: 'zero-inference', depth: 0 }, { signal: s }), signal);
    signal?.throwIfAborted();
    if (grant?.allowed !== true || grant.depth !== 0 || !scopeKeys.every(k => grant.scope?.[k] === bound[k])) throw denied();
  }
  return {
    scope: bound,
    async status({ idempotencyKey, signal } = {}) {
      if (typeof idempotencyKey !== 'string' || !idempotencyKey || idempotencyKey.length > 256) throw denied();
      await check(signal);
      if (owned.size + pending >= 1024) {
        // Completed references can be forgotten. Never evict active jobs.
        const completed = [...owned].find(([, state]) => ['succeeded', 'failed', 'cancelled', 'uncertain'].includes(state));
        if (!completed) throw denied();
        owned.delete(completed[0]);
      }
      const key = createHash('sha256').update(JSON.stringify(['jose-donut-v1', bound, idempotencyKey])).digest('hex');
      // Donut's platform service owns scheduling, authentication and execution.
      if (pending >= 16) throw denied();
      pending++;
      try {
        const job = await call(s => request('POST', 'enqueue', { idempotencyKey: 'jose-' + key,
          mode: 'zero-inference', steps: [{ type: 'system.status' }] }, { signal: s }), signal);
        if (!validJob(job?.id)) throw denied();
        const result = view(job);
        owned.set(job.id, result.state);
        return result;
      } finally { pending--; }
    },
    async get(id, { signal } = {}) {
      if (!validJob(id) || !owned.has(id)) throw denied();
      await check(signal);
      const state = await call(s => request('GET', 'status', undefined, { signal: s }), signal);
      const job = Array.isArray(state?.executions) ? state.executions.find(job => job.id === id) : null;
      if (!job) return null;
      const result = view(job);
      owned.set(id, result.state);
      return result;
    },
    async cancel(id, { signal } = {}) {
      if (!validJob(id) || !owned.has(id)) throw denied();
      await check(signal);
      const result = view(await call(s => request('POST', 'cancel', { id }, { signal: s }), signal));
      if (result.id !== id) throw denied();
      owned.set(id, result.state);
      return result;
    }
  };
}
