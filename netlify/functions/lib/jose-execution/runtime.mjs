// Adapted from Donut daemon/execution-runtime.mjs. This queue is local to Jose.
// Durable, local execution queue. Handlers are trusted, permission-checked
// operations registered by the application. They must honor the supplied signal.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { assertNoSecret } from './secretguard.mjs';
import { validateReasoningMode, validateBudget, consumeBudget } from './platform-contracts.mjs';

export const REASONING_MODES = Object.freeze(['auto', 'strictly-local', 'zero-inference', 'deep']);
const LIMITS = Object.freeze({
  auto: { tokens: 1400, calls: 2, milliseconds: 120000 },
  'strictly-local': { tokens: 4000, calls: 4, milliseconds: 180000 },
  'zero-inference': { tokens: 0, calls: 0, milliseconds: 120000 },
  deep: { tokens: 24000, calls: 12, milliseconds: 600000 }
});
const limits = mode => ({ maxSteps: mode === 'deep' ? 64 : 32, maxAttempts: mode === 'deep' ? 4 : 3, maxTokensPerCall: mode === 'deep' ? 2000 : 1000 });
const NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/;
const hash = x => createHash('sha256').update(x).digest('hex');
function fail(code, message) { return Object.assign(new Error(message), { code }); }
function canonical(value, depth = 0) {
  if (depth > 20) throw fail('invalid', 'Execution data is too deeply nested.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(v => canonical(v, depth + 1));
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const out = Object.create(null);
    for (const k of Object.keys(value).sort()) {
      if (/^(?:password|passwd|passcode|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)$/i.test(k) &&
          typeof value[k] === 'string' && value[k].length) throw fail('invalid', 'Credentials cannot be stored in execution data.');
      out[k] = canonical(value[k], depth + 1);
    }
    return out;
  }
  throw fail('invalid', 'Execution data must be JSON.');
}
function encode(value) {
  const s = JSON.stringify(canonical(value));
  if (Buffer.byteLength(s) > 131072) throw fail('invalid', 'Execution data is too large.');
  assertNoSecret(s);
  return s;
}
function actor(owner) {
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 200) throw fail('invalid', 'Invalid execution owner.');
  return hash(owner);
}
export function executionBudget(mode = 'auto', overrides = {}) {
  validateReasoningMode(mode);
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
      Object.keys(overrides).some(k => !['tokens', 'calls', 'milliseconds'].includes(k)))
    throw fail('invalid', 'Invalid execution budget.');
  const budget = validateBudget({ ...LIMITS[mode], ...overrides });
  // A caller may reduce the mode budget, but cannot silently expand it.
  consumeBudget(LIMITS[mode], budget);
  if (!budget.milliseconds || (mode === 'zero-inference' && (budget.tokens || budget.calls)) ||
      (budget.calls && !budget.tokens)) throw fail('invalid', 'Budget is incompatible with reasoning mode.');
  return budget;
}
function databaseFile(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw fail('invalid', 'An absolute execution storage directory is required.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (process.platform !== 'win32' && (dir.mode & 0o077)))
    throw fail('storage', 'Execution storage must be a private directory.');
  const file = path.join(home, 'execution-queue.sqlite');
  try { closeSync(openSync(file, 'wx', 0o600)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077)))
    throw fail('storage', 'Unsafe execution storage file.');
  return file;
}

export function createExecutionRuntime({ home, handlers = {}, localInfer, now = Date.now, leaseMs = 30000 } = {}) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 10 || leaseMs > 3600000) throw fail('invalid', 'Invalid lease duration.');
  const registry = new Map();
  for (const [name, h] of Object.entries(handlers)) {
    if (!NAME.test(name) || !h || !['zero-inference', 'strictly-local'].includes(h.reasoning) ||
        typeof h.execute !== 'function' || (h.retrySafe !== undefined && typeof h.retrySafe !== 'boolean'))
      throw fail('invalid', 'Invalid execution handler.');
    registry.set(name, Object.freeze({ ...h }));
  }
  const db = new DatabaseSync(databaseFile(home));
  db.exec(`PRAGMA busy_timeout=${Math.min(5000, Math.max(1, Math.floor(leaseMs / 3)))}; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, idem TEXT NOT NULL,
      fingerprint TEXT NOT NULL, state TEXT NOT NULL, available INTEGER NOT NULL,
      created INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(owner,idem));
    CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(state,available,created,id);`);
  let closed = false;
  function transaction(fn) {
    if (closed) throw fail('closed', 'Execution runtime is closed.');
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }
  const read = id => {
    const row = db.prepare('SELECT data FROM jobs WHERE id=?').get(id);
    return row ? JSON.parse(row.data) : null;
  };
  const save = r => {
    r.updated = now();
    db.prepare('UPDATE jobs SET state=?,available=?,data=? WHERE id=?')
      .run(r.state, r.available, JSON.stringify(r), r.id);
  };
  const view = r => r && ({
    id: r.id, state: r.state, index: r.index, total: r.steps.length, mode: r.mode,
    budget: { ...r.budget }, remaining: { ...r.remaining,
      milliseconds: r.deadline === null ? r.budget.milliseconds : Math.max(0, Math.min(r.budget.milliseconds, r.deadline - now())) },
    inferenceCalls: r.inferenceCalls, attempts: r.attempts,
    cancelRequested: r.cancelRequested, suspendRequested: r.suspendRequested === true, results: structuredClone(r.results),
    created: r.created, updated: r.updated, available: r.available,
    ...(r.state === 'uncertain' ? { reviewRequired: true } : {})
  });
  function recoverExpired() {
    const expired = db.prepare("SELECT data FROM jobs WHERE state='queued' AND json_extract(data,'$.deadline') <= ?").all(now());
    for (const row of expired) {
      const r = JSON.parse(row.data); r.state = 'failed'; save(r);
    }
    const rows = db.prepare("SELECT data FROM jobs WHERE state='running'").all();
    let count = expired.length;
    for (const row of rows) {
      const r = JSON.parse(row.data);
      if (r.lease.until > now()) continue;
      // A dispatch can have succeeded before the process lost its lease.
      if (r.inFlight && (!r.inFlight.retrySafe || registry.get(r.steps[r.index]?.type)?.retrySafe !== true)) r.state = 'uncertain';
      else if (r.cancelRequested) r.state = 'cancelled';
      else if (r.suspendRequested) r.state = 'suspended';
      else if ((r.inFlight && r.attempts >= limits(r.mode).maxAttempts) || (r.deadline !== null && r.deadline <= now())) r.state = 'failed';
      else r.state = 'queued';
      r.lease = null; r.inFlight = null; r.available = now(); save(r); count++;
    }
    return count;
  }
  function ownedLease(id, token) {
    const r = read(id);
    if (!r || r.state !== 'running' || !r.lease || r.lease.token !== token || r.lease.until <= now())
      throw fail('lease_lost', 'Execution lease is no longer valid.');
    return r;
  }
  const api = {
    enqueue({ owner, idempotencyKey, steps, mode = 'auto', budget: overrides = {} }) {
      const ownerHash = actor(owner), budget = executionBudget(mode, overrides);
      if (typeof idempotencyKey !== 'string' || !idempotencyKey || idempotencyKey.length > 256)
        throw fail('invalid', 'An idempotency key is required.');
      if (!Array.isArray(steps) || !steps.length || steps.length > limits(mode).maxSteps)
        throw fail('invalid', 'Invalid execution steps.');
      const cleanSteps = steps.map(s => {
        if (!s || !NAME.test(s.type) || !registry.has(s.type)) throw fail('invalid', 'Unknown execution handler.');
        const h = registry.get(s.type);
        if ((!budget.calls || mode === 'zero-inference') && h.reasoning !== 'zero-inference')
          throw fail('reasoning_denied', 'This mode does not permit inference.');
        return { type: s.type, input: JSON.parse(encode(s.input === undefined ? null : s.input)) };
      });
      const fingerprint = hash(encode({ steps: cleanSteps, mode, budget }));
      const idem = hash(idempotencyKey);
      return transaction(() => {
        const existing = db.prepare('SELECT fingerprint,data FROM jobs WHERE owner=? AND idem=?').get(ownerHash, idem);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw fail('idempotency_conflict', 'Idempotency key was used for a different execution.');
          return view(JSON.parse(existing.data));
        }
        const t = now(), r = { id: randomUUID(), owner: ownerHash, steps: cleanSteps, mode, budget,
          state: 'queued', index: 0, attempts: 0, inferenceCalls: 0, remaining: { ...budget }, deadline: null, results: [],
          cancelRequested: false, suspendRequested: false, lease: null, inFlight: null, available: t, created: t, updated: t };
        db.prepare('INSERT INTO jobs(id,owner,idem,fingerprint,state,available,created,data) VALUES(?,?,?,?,?,?,?,?)')
          .run(r.id, ownerHash, idem, fingerprint, r.state, t, t, JSON.stringify(r));
        return view(r);
      });
    },
    get(owner, id) {
      const who = actor(owner);
      if (closed) throw fail('closed', 'Execution runtime is closed.');
      const r = read(id); return r?.owner === who ? view(r) : null;
    },
    list(owner, limit = 50) {
      const who = actor(owner);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw fail('invalid', 'Invalid list limit.');
      if (closed) throw fail('closed', 'Execution runtime is closed.');
      return db.prepare('SELECT data FROM jobs WHERE owner=? ORDER BY created DESC,id DESC LIMIT ?')
        .all(who, limit).map(row => view(JSON.parse(row.data)));
    },
    recover() { return transaction(recoverExpired); },
    claim(worker = randomUUID(), owner) {
      if (typeof worker !== 'string' || !NAME.test(worker) && !/^[0-9a-f-]{36}$/.test(worker))
        throw fail('invalid', 'Invalid worker name.');
      const who = owner === undefined ? null : actor(owner);
      return transaction(() => {
        recoverExpired();
        let r;
        while (true) {
          const row = who === null
            ? db.prepare("SELECT data FROM jobs WHERE state='queued' AND available<=? ORDER BY created,id LIMIT 1").get(now())
            : db.prepare("SELECT data FROM jobs WHERE state='queued' AND available<=? AND owner=? ORDER BY created,id LIMIT 1").get(now(), who);
          if (!row) return null;
          r = JSON.parse(row.data);
          if (r.deadline === null || r.deadline > now()) break;
          r.state = 'failed'; save(r);
        }
        r.state = 'running'; r.deadline ??= now() + r.budget.milliseconds;
        r.lease = { worker, token: randomUUID(), until: now() + leaseMs };
        save(r); return { ...view(r), lease: { ...r.lease } };
      });
    },
    heartbeat(id, token) {
      return transaction(() => {
        const r = ownedLease(id, token);
        r.lease.until = now() + leaseMs; save(r);
        return { until: r.lease.until, cancelRequested: r.cancelRequested };
      });
    },
    beginStep(id, token) {
      return transaction(() => {
        const r = ownedLease(id, token);
        if (r.cancelRequested) { r.state = 'cancelled'; r.lease = null; save(r); return null; }
        if (r.suspendRequested) { r.state = 'suspended'; r.lease = null; save(r); return null; }
        if (r.deadline <= now()) { r.state = 'failed'; r.lease = null; save(r); return null; }
        if (r.inFlight || r.index >= r.steps.length) throw fail('state', 'Step cannot be started.');
        const step = r.steps[r.index], h = registry.get(step.type);
        if (!h || ((!r.budget.calls || r.mode === 'zero-inference') && h.reasoning !== 'zero-inference'))
          throw fail('reasoning_denied', 'Execution handler is unavailable or disallowed.');
        if (r.attempts >= limits(r.mode).maxAttempts) throw fail('budget', 'Attempt budget exhausted.');
        r.attempts++; r.inFlight = { retrySafe: h.retrySafe === true }; save(r);
        return { ...structuredClone(step), idempotencyKey: r.id + '/' + r.index, index: r.index,
          mode: r.mode, reasoning: h.reasoning, budget: { ...r.budget }, deadline: r.deadline };
      });
    },
    reserveInference(id, token, maxTokens) {
      return transaction(() => {
        const r = ownedLease(id, token), h = registry.get(r.steps[r.index]?.type);
        if (!r.inFlight || h?.reasoning !== 'strictly-local' || r.mode === 'zero-inference' ||
            r.cancelRequested || !Number.isSafeInteger(maxTokens) || maxTokens < 1 ||
            maxTokens > limits(r.mode).maxTokensPerCall || r.deadline <= now() ||
            r.remaining.calls < 1 || r.remaining.tokens < maxTokens)
          throw fail('reasoning_denied', 'Local inference is not permitted or its budget is exhausted.');
        r.remaining = consumeBudget(r.remaining, { tokens: maxTokens, calls: 1, milliseconds: 0 });
        r.inferenceCalls++; save(r);
      });
    },
    checkpoint(id, token, result) {
      const clean = JSON.parse(encode(result === undefined ? null : result));
      return transaction(() => {
        const r = ownedLease(id, token);
        if (!r.inFlight) throw fail('state', 'No step is in progress.');
        r.results.push(clean); r.index++; r.attempts = 0; r.inFlight = null;
        if (r.index === r.steps.length) { r.state = 'succeeded'; r.lease = null; }
        else if (r.cancelRequested) { r.state = 'cancelled'; r.lease = null; }
        else if (r.suspendRequested) { r.state = 'suspended'; r.lease = null; }
        save(r); return view(r);
      });
    },
    fail(id, token, { retryable = false, noEffect = false, delayMs = 0 } = {}) {
      if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 3600000) throw fail('invalid', 'Invalid retry delay.');
      return transaction(() => {
        const r = ownedLease(id, token), safe = !r.inFlight || r.inFlight.retrySafe || noEffect;
        if (!safe) r.state = 'uncertain';
        else if (r.cancelRequested) r.state = 'cancelled';
        else if (retryable && r.attempts < limits(r.mode).maxAttempts && r.deadline > now()) { r.state = 'queued'; r.available = now() + delayMs; }
        else r.state = 'failed';
        r.lease = null; r.inFlight = null; save(r); return view(r);
      });
    },
    cancel(owner, id) {
      const who = actor(owner);
      return transaction(() => {
        const r = read(id);
        if (!r || r.owner !== who) return null;
        if (['queued', 'running', 'suspended'].includes(r.state)) {
          r.cancelRequested = true;
          if (['queued', 'suspended'].includes(r.state)) r.state = 'cancelled';
          save(r);
        }
        return view(r);
      });
    },
    suspend(owner, id) {
      const who = actor(owner);
      return transaction(() => {
        const r = read(id);
        if (!r || r.owner !== who) return null;
        if (['queued', 'running'].includes(r.state)) {
          r.suspendRequested = true;
          if (r.state === 'queued') r.state = 'suspended';
          save(r);
        }
        return view(r);
      });
    },
    resume(owner, id) {
      const who = actor(owner);
      return transaction(() => {
        const r = read(id);
        if (!r || r.owner !== who) return null;
        if (r.state === 'suspended') {
          r.suspendRequested = false;
          r.state = 'queued';
          r.available = now();
          save(r);
        }
        return view(r);
      });
    },
    // An operator must inspect an uncertain external effect before resolving it.
    // A retry is explicit and still subject to the original attempt budget.
    resolve(owner, id, { outcome, result } = {}) {
      const who = actor(owner);
      if (!['completed', 'not-performed', 'stop'].includes(outcome)) throw fail('invalid', 'Invalid recovery outcome.');
      const clean = outcome === 'completed' ? JSON.parse(encode(result === undefined ? null : result)) : null;
      return transaction(() => {
        const r = read(id);
        if (!r || r.owner !== who || r.state !== 'uncertain') return null;
        if (outcome === 'completed') {
          r.results.push(clean); r.index++; r.attempts = 0;
          r.state = r.index === r.steps.length ? 'succeeded' : r.cancelRequested ? 'cancelled' : 'queued';
        } else if (outcome === 'stop' || r.cancelRequested || r.attempts >= limits(r.mode).maxAttempts) r.state = 'cancelled';
        else r.state = 'queued';
        r.available = now(); save(r); return view(r);
      });
    },
    async runNext(worker, owner) {
      const job = api.claim(worker, owner);
      if (!job) return null;
      const token = job.lease.token, controller = new AbortController();
      let deadline = null;
      const pulse = () => {
        if (controller.signal.aborted) return;
        if (deadline !== null && now() >= deadline) { controller.abort(); return; }
        try { if (api.heartbeat(job.id, token).cancelRequested) controller.abort(); }
        catch { controller.abort(); }
      };
      const timer = setInterval(pulse, Math.max(5, Math.floor(leaseMs / 3)));
      timer.unref?.();
      try {
        while (true) {
          let step;
          try { step = api.beginStep(job.id, token); }
          catch (e) {
            if (e.code === 'lease_lost') throw e;
            return api.fail(job.id, token, { noEffect: true });
          }
          if (!step) { const r = read(job.id); return view(r); }
          deadline = step.deadline;
          const h = registry.get(step.type);
          const context = {
            signal: controller.signal, idempotencyKey: step.idempotencyKey, mode: step.mode,
            infer: async request => {
              if (typeof localInfer !== 'function' || !request || typeof request !== 'object' ||
                  Object.keys(request).some(k => !['messages', 'maxTokens'].includes(k)) ||
                  !Array.isArray(request.messages)) throw fail('reasoning_denied', 'Only the configured local inference service is available.');
              encode(request.messages);
              api.reserveInference(job.id, token, request.maxTokens);
              return localInfer({ messages: structuredClone(request.messages), maxTokens: request.maxTokens, signal: controller.signal });
            }
          };
          let result;
          try {
            const timeout = setTimeout(() => controller.abort(), Math.max(1, step.deadline - now()));
            timeout.unref?.();
            let onAbort;
            try {
              const aborted = new Promise((_, reject) => {
                onAbort = () => reject(fail('aborted', 'Execution was interrupted.'));
                controller.signal.addEventListener('abort', onAbort, { once: true });
                if (controller.signal.aborted) onAbort();
              });
              result = await Promise.race([Promise.resolve().then(() => {
                controller.signal.throwIfAborted();
                return h.execute(step.input, context);
              }), aborted]);
            } finally {
              clearTimeout(timeout);
              if (onAbort) controller.signal.removeEventListener('abort', onAbort);
            }
          }
          catch (e) {
            return api.fail(job.id, token, { retryable: e?.retryable === true, noEffect: e?.noEffect === true,
              delayMs: Number.isSafeInteger(e?.delayMs) && e.delayMs >= 0 && e.delayMs <= 3600000 ? e.delayMs : 0 });
          }
          let updated;
          try { updated = api.checkpoint(job.id, token, result); }
          catch (e) {
            if (e.code === 'lease_lost') throw e;
            return api.fail(job.id, token);
          }
          if (updated.state !== 'running') return updated;
          if (controller.signal.aborted) return api.fail(job.id, token, { noEffect: true });
        }
      } finally { clearInterval(timer); }
    },
    close() { if (!closed) { db.close(); closed = true; } }
  };
  return api;
}
