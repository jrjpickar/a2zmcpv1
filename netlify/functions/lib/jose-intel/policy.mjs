// Reasoning policy: decides which model may answer and how much it may spend.
// The budget is reserved before each call and never refunded, so a failed call still counts.
// There is no fallback from one model to another after a failure: the caller sees the reason and decides.
import { CLASSIFICATIONS, ContractError } from './contracts.mjs';

// Lower rank is stricter. A child may only move down this list, never up.
const RANK = Object.freeze({ 'zero-inference': 0, 'strictly-local': 1, auto: 2, deep: 3 });
const DEFAULT_BUDGET = Object.freeze({ calls: 2, tokens: 2000 });

function assertMode(mode) {
  if (!Object.hasOwn(RANK, mode)) throw new ContractError('Invalid reasoning mode.', 'bad_policy', 400);
  return mode;
}
function whole(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new ContractError('Invalid ' + field + '.', 'bad_policy', 400);
  return value;
}

export function narrowMode(parent, child) {
  assertMode(parent);
  if (child === undefined || child === null) return parent;
  assertMode(child);
  if (RANK[child] > RANK[parent]) throw new ContractError('A child cannot loosen the reasoning mode.', 'reasoning_denied', 403);
  return child;
}

// Runs fn with a signal that aborts on cancel or on timeout. A provider that ignores its signal
// still cannot hold the caller past the deadline, because the race rejects when the signal fires.
// The timer is ref'd on purpose: an unref'd timeout would let the process exit while a call is still pending.
export function bounded(fn, { signal, timeoutMs } = {}) {
  const ctl = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ctl.abort(Object.assign(new Error('Timed out.'), { name: 'TimeoutError' })), timeoutMs) : null;
  const sig = AbortSignal.any([signal, ctl.signal].filter(Boolean));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(sig.reason);
    const done = () => { clearTimeout(timer); sig.removeEventListener('abort', onAbort); };
    if (sig.aborted) { done(); return reject(sig.reason); }
    sig.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => fn(sig)).then(value => { done(); resolve(value); }, err => { done(); reject(err); });
  });
}

export function createPolicy({ mode = 'auto', budget = {}, externalApproved = false, externalTokenBudget = 0, dataClass = 'internal', justified = false } = {}) {
  assertMode(mode);
  if (!CLASSIFICATIONS.includes(dataClass)) throw new ContractError('Invalid data class.', 'bad_policy', 400);
  // Deep is the most capable and most expensive mode. It needs explicit approval for external models.
  if (mode === 'deep' && externalApproved !== true) throw new ContractError('Deep reasoning needs explicit approval.', 'reasoning_denied', 403);
  const limit = { calls: whole(budget.calls ?? DEFAULT_BUDGET.calls, 'call budget'), tokens: whole(budget.tokens ?? DEFAULT_BUDGET.tokens, 'token budget') };
  const externalLimit = whole(externalTokenBudget, 'external token budget');
  // reportedTokens stays null until a provider reports a count. It is never estimated.
  const used = { calls: 0, reservedTokens: 0, externalTokens: 0, reportedTokens: null };
  const externalAllowed = externalApproved === true && dataClass === 'public' && justified === true;

  // Returns { via, fn } or { reason }. Auto uses local when given. Deep prefers external when allowed.
  // Neither mode falls through to the other model after a failed call.
  function route(maxTokens, { local, external }) {
    if (mode === 'zero-inference') return { reason: 'zero-inference' };
    if (mode === 'strictly-local') return local ? { via: 'local', fn: local } : { reason: 'no-local-model' };
    const externalPlan = () => {
      if (!external) return { reason: 'no-external-model' };
      if (!externalAllowed) return { reason: 'external-not-allowed' };
      if (used.externalTokens + maxTokens > externalLimit) return { reason: 'external-budget' };
      return { via: 'external', fn: external };
    };
    if (mode === 'deep') {
      const plan = externalPlan();
      if (!plan.reason) return plan;
      return local ? { via: 'local', fn: local } : plan;
    }
    if (local) return { via: 'local', fn: local };
    return externalPlan();
  }

  async function infer(request = {}, { local = null, external = null, signal } = {}) {
    if (mode === 'zero-inference') return { ok: false, reason: 'zero-inference' };
    const maxTokens = whole(request.maxTokens, 'max tokens');
    if (maxTokens < 1) throw new ContractError('Invalid max tokens.', 'bad_policy', 400);
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const plan = route(maxTokens, { local, external });
    if (plan.reason) return { ok: false, reason: plan.reason };
    if (used.calls + 1 > limit.calls || used.reservedTokens + maxTokens > limit.tokens) return { ok: false, reason: 'budget' };
    // Reserve before the call. Nothing is given back if the call fails.
    used.calls += 1;
    used.reservedTokens += maxTokens;
    if (plan.via === 'external') used.externalTokens += maxTokens;
    try {
      const res = await bounded(sig => plan.fn({ messages: request.messages, maxTokens }, { signal: sig }),
        { signal, timeoutMs: request.timeoutMs });
      if (!res || typeof res.text !== 'string' || !res.text.trim()) return { ok: false, via: plan.via, reason: 'failed' };
      const reported = Number.isSafeInteger(res.tokens) && res.tokens >= 0 ? res.tokens : null;
      if (reported !== null) used.reportedTokens = (used.reportedTokens ?? 0) + reported;
      return { ok: true, via: plan.via, text: res.text, ...(typeof res.provider === 'string' ? { provider: res.provider } : {}),
        ...(typeof res.model === 'string' ? { model: res.model } : {}), ...(reported !== null ? { tokens: reported } : {}) };
    } catch (err) {
      const reason = signal?.aborted ? 'aborted' : err?.name === 'TimeoutError' ? 'timeout' : 'failed';
      return { ok: false, via: plan.via, reason };
    }
  }

  // Measured values only. reportedTokens is absent when no provider reported a count.
  const usage = () => ({ calls: used.calls, reservedTokens: used.reservedTokens, externalTokens: used.externalTokens,
    ...(used.reportedTokens === null ? {} : { reportedTokens: used.reportedTokens }) });
  return { mode, infer, usage };
}
