// Host-only Jose delegation. Authentication, policy and approvals belong to the host.
import { createHash } from 'node:crypto';
import { createExecutionRuntime, executionBudget } from './jose-execution/runtime.mjs';
import { authorize, validateCapability, validateIdentity, validateReasoningMode } from './jose-execution/platform-contracts.mjs';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
const ACTION = /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/;
const delegate = Object.freeze({ app: 'jose', action: 'delegate', kind: 'delegate' });
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const denied = () => fail('permission_denied', 'Delegation is not authorized.', 403);
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');

function scopeOf(scope) {
  if (!record(scope) || !['organization', 'project', 'device'].every(k => typeof scope[k] === 'string' && NAME.test(scope[k])))
    denied();
  return { organization: scope.organization, project: scope.project, device: scope.device };
}
function principalOf(value) {
  if (!record(value) || !Array.isArray(value.grants)) denied();
  const identity = validateIdentity(value.identity), scope = scopeOf(value.scope);
  return { identity, scope, grants: value.grants };
}
const reference = p => ({ identityId: p.identity.id, scope: p.scope });
const ownerOf = p => digest(reference(p));
function text(v, label, max) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail('invalid', 'Invalid ' + label + '.');
  return v.trim();
}
function requestOf(value) {
  if (!record(value) || Object.keys(value).some(k => !['action', 'input', 'idempotencyKey', 'mode', 'budget', 'objective', 'acceptanceCriteria'].includes(k)))
    fail('invalid', 'Invalid delegation request.');
  const action = text(value.action, 'action', 80);
  if (!ACTION.test(action)) fail('invalid', 'Invalid action.');
  const idempotencyKey = text(value.idempotencyKey, 'idempotency key', 256);
  const objective = text(value.objective, 'objective', 1000);
  if (!Array.isArray(value.acceptanceCriteria) || !value.acceptanceCriteria.length || value.acceptanceCriteria.length > 20)
    fail('invalid', 'Invalid acceptance criteria.');
  const acceptanceCriteria = value.acceptanceCriteria.map(v => text(v, 'acceptance criterion', 1000));
  const mode = validateReasoningMode(value.mode ?? 'auto');
  const budget = executionBudget(mode, value.budget ?? {});
  return { action, input: value.input ?? null, idempotencyKey, objective, acceptanceCriteria, mode, budget };
}

// The host supplies a synchronous authenticator and policy lookup. Never pass client
// identity, grants or approval flags through to these hooks as authority.
export function createJoseDelegation({ home, authenticate, resolvePrincipal, actions = {}, verifyApproval = () => false,
  emit = () => {}, localInfer, now, leaseMs, allowDeep = () => false } = {}) {
  if (typeof authenticate !== 'function' || typeof resolvePrincipal !== 'function' ||
      typeof verifyApproval !== 'function' || typeof emit !== 'function' || typeof allowDeep !== 'function') fail('invalid_config', 'Trusted policy hooks are required.');
  const registry = new Map(), handlers = {};
  for (const [name, spec] of Object.entries(actions)) {
    if (!ACTION.test(name) || !record(spec) || typeof spec.execute !== 'function' ||
        !['zero-inference', 'strictly-local'].includes(spec.reasoning) ||
        (spec.retrySafe !== undefined && typeof spec.retrySafe !== 'boolean')) fail('invalid_config', 'Invalid delegation action.');
    const capability = validateCapability(spec.capability);
    if (capability.kind === 'delegate') fail('invalid_config', 'Recursive delegation is not supported.');
    registry.set(name, { ...spec, capability });
  }
  function lookup(ref) {
    const p = principalOf(resolvePrincipal(structuredClone(ref)));
    if (p.identity.id !== ref.identityId || digest(p.scope) !== digest(scopeOf(ref.scope))) denied();
    return p;
  }
  function caller(credential) {
    const p = principalOf(authenticate(credential));
    const current = lookup(reference(p));
    authorize({ identity: current.identity, capability: delegate, grants: current.grants });
    return current;
  }
  function check(p, spec, request) {
    if (request.mode === 'deep' && allowDeep() !== true) denied();
    authorize({ identity: p.identity, capability: delegate, grants: p.grants });
    const approved = verifyApproval({ principal: reference(p), capability: spec.capability,
      input: request.input, objective: request.objective, acceptanceCriteria: request.acceptanceCriteria }) === true;
    authorize({ identity: p.identity, capability: spec.capability, grants: p.grants, approved });
  }
  function event(type, sessionId, payload) {
    // Telemetry must never break execution or carry request content.
    try { emit({ type, sessionId, time: now ? now() : Date.now(), payload }); } catch {}
  }
  for (const [name, spec] of registry) {
    handlers[name] = {
      reasoning: spec.reasoning, retrySafe: spec.retrySafe === true,
      async execute(envelope, context) {
        let p;
        try { p = lookup(envelope.principal); check(p, spec, { ...envelope, mode: context.mode }); }
        catch (error) { error.noEffect = true; throw error; }
        const session = context.idempotencyKey.split('/')[0], toolUseId = context.idempotencyKey;
        event('subagent_dispatch', session, { parent: 'main', child: 'jose' });
        event('agent_spawn', session, { name: 'jose', parent: 'main' });
        event('tool_call_start', session, { agent: 'jose', tool: name, toolUseId });
        try {
          const result = await spec.execute(envelope.input, { ...context, principal: reference(p),
            objective: envelope.objective, acceptanceCriteria: envelope.acceptanceCriteria });
          event('tool_call_end', session, { agent: 'jose', tool: name, toolUseId, isError: false });
          event('subagent_return', session, { child: 'jose' });
          event('agent_complete', session, { name: 'jose' });
          return result;
        } catch (error) {
          event('tool_call_end', session, { agent: 'jose', tool: name, toolUseId, isError: true });
          event('agent_idle', session, { name: 'jose' });
          throw error;
        }
      }
    };
  }
  const runtime = createExecutionRuntime({ home, handlers, localInfer, now, leaseMs });
  return {
    submit(credential, value) {
      const p = caller(credential), request = requestOf(value), spec = registry.get(request.action);
      if (!spec) denied();
      check(p, spec, request);
      const { action, input, idempotencyKey, mode, budget, objective, acceptanceCriteria } = request;
      return runtime.enqueue({ owner: ownerOf(p), idempotencyKey, mode, budget, steps: [{ type: action,
        input: { principal: reference(p), input, objective, acceptanceCriteria } }] });
    },
    get(credential, id) { const p = caller(credential); return runtime.get(ownerOf(p), id); },
    cancel(credential, id) { const p = caller(credential); return runtime.cancel(ownerOf(p), id); },
    suspend(credential, id) { const p = caller(credential); return runtime.suspend(ownerOf(p), id); },
    resume(credential, id) { const p = caller(credential); return runtime.resume(ownerOf(p), id); },
    describe(credential) {
      const p = caller(credential);
      authorize({ identity: p.identity, capability: delegate, grants: p.grants });
      return [...registry].filter(([, s]) => p.grants.some(g => g.identity === p.identity.id && g.enabled === true &&
        g.app === s.capability.app && g.action === s.capability.action && g.kind === s.capability.kind))
        .map(([action, s]) => ({ action, capability: { ...s.capability }, reasoning: s.reasoning,
          requiresApproval: s.capability.kind === 'write' || !p.grants.some(g => g.identity === p.identity.id &&
            g.enabled === true && g.app === s.capability.app && g.action === s.capability.action &&
            g.kind === s.capability.kind && g.requiresApproval === false) }));
    },
    // Trusted host worker only. Do not expose runNext or close as client routes.
    runNext(worker) { return runtime.runNext(worker); },
    close() { runtime.close(); },
  };
}
