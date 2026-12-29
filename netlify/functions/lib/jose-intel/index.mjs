// Jose's intelligence for its hosts. intelligenceActions gives read actions in the shape of createJoseDelegation({ actions }).
// These actions call only the tests, collectors and criteria the host registered. A caller picks a criterion by id and
// gives a subject reference; it never supplies text, checks or thresholds, so caller words cannot become a checked fact.
import { createHash } from 'node:crypto';
import { AUDIT_TARGETS, ContractError, contractId } from './contracts.mjs';
import { createInvestigator } from './investigate.mjs';
import { createAuditor } from './auditor.mjs';
import { CHECKS } from './checks.mjs';
import { buildPackage } from './transfer.mjs';

// Short enough that the host's secret guard does not take an id for a key (under 40 characters with its prefix).
const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
const only = (input, keys) => {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) throw new ContractError('Invalid intelligence input.');
  return input;
};
const REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const KIND = /^[a-z][a-z-]{0,39}$/;
// Identity and scope come from the host's authenticated context, never from the input.
// The id covers scope, identity, action and key, so the same key in another project or by another action is a new package.
const contextOf = (context, action) => {
  const scope = context?.principal?.scope;
  if (!scope || !context.idempotencyKey) throw new ContractError('An authenticated context is required.', 'permission_denied', 403);
  const who = context.principal.identityId ?? '';
  const parts = [scope.organization, scope.project, who, action, context.idempotencyKey];
  return { scope: { organization: scope.organization, project: scope.project }, executionId: 'intel-' + digest(parts.join('\u0000')), signal: context.signal };
};

// The host's criteria. Each must name a valid target, text, collector and check.
function registeredCriteria(criteria) {
  const out = {};
  for (const [key, c] of Object.entries(criteria || {})) {
    contractId(key, 'criterion id');
    if (!AUDIT_TARGETS.includes(c?.target) || typeof c.text !== 'string' || !c.text.trim() || c.text.length > 600
      || typeof c.collector !== 'string' || typeof c.check !== 'string') throw new ContractError('Invalid criterion: ' + key + '.');
    out[key] = c;
  }
  return out;
}

// Checks the audit request and returns the registered criteria it names. Refuses anything the caller added.
function auditRequest(input, criteria) {
  const { subject, criteria: ids, claims = [] } = only(input, ['subject', 'criteria', 'claims']);
  if (!subject || typeof subject !== 'object' || Array.isArray(subject) || Object.keys(subject).some(key => !['kind', 'ref'].includes(key))
    || typeof subject.kind !== 'string' || !KIND.test(subject.kind) || typeof subject.ref !== 'string' || !REF.test(subject.ref)) throw new ContractError('Invalid subject reference.');
  if (!Array.isArray(ids) || !ids.length || ids.length > 20) throw new ContractError('Give one or more registered criteria, each once.');
  if (new Set(ids).size !== ids.length) throw new ContractError('Give one or more registered criteria, each once.');
  const chosen = ids.map(id => {
    if (typeof id !== 'string' || !Object.hasOwn(criteria, id)) throw new ContractError('Unknown criterion.');
    return { id, ...criteria[id] };
  });
  if (new Set(chosen.map(c => c.target)).size !== 1) throw new ContractError('Criteria must share one target.');
  if (!Array.isArray(claims) || claims.length > 40) throw new ContractError('Claims must be a list of up to 40.');
  const cleanClaims = claims.map(claim => {
    const c = only(claim, ['id', 'criterion', 'says', 'text']);
    if (typeof c.criterion !== 'string' || !ids.includes(c.criterion)) throw new ContractError('A claim must name a requested criterion.');
    if (!['pass', 'fail'].includes(c.says) || typeof c.text !== 'string') throw new ContractError('Invalid claim.');
    return c;
  });
  return {
    subject: { kind: subject.kind, ref: subject.ref }, target: chosen[0].target, claims: cleanClaims,
    acceptance: chosen.map(c => ({ id: c.id, text: c.text, collector: c.collector, check: c.check, options: c.options || {}, maxAgeMs: c.maxAgeMs, timeoutMs: c.timeoutMs })),
  };
}

export function intelligenceActions({ tests = [], collectors = {}, checks = {}, criteria = {}, coverage = null, knowledge = null, workflows = [], outbox = null, local = false, emit, now } = {}) {
  const registry = registeredCriteria(criteria);
  // Queues a package for Donut. Only a pending package in the same scope counts as queued; anything else says why.
  const queue = async (pack, scope) => {
    if (!outbox) return { queued: false, queueReason: 'No outbox is set up on this host.' };
    try {
      const result = await outbox.put(pack);
      if (result.status === 'pending') return { queued: true };
      return { queued: false, queueReason: 'The package was already ' + result.status + '.' };
    } catch (error) {
      if (error?.code !== 'conflict') return { queued: false, queueError: error?.code || 'failed', queueReason: 'The outbox refused the package.' };
      // Same id, other content: the first one stands. It counts as queued only if it is still pending in this scope.
      const held = await outbox.peek(pack.id);
      if (held && held.scope.organization === scope.organization && held.scope.project === scope.project && held.status === 'pending') return { queued: true };
      if (held && (held.scope.organization !== scope.organization || held.scope.project !== scope.project)) return { queued: false, queueError: 'conflict', queueReason: 'The id is held for another scope.' };
      return { queued: false, queueError: 'conflict', queueReason: 'The stored package is already ' + (held?.status || 'gone') + ', so this content was not queued.' };
    }
  };
  const investigate = mode => async (input, context) => {
    const { problem } = only(input, ['problem']);
    const { scope, executionId, signal } = contextOf(context, 'investigate');
    const engine = createInvestigator({ tests, coverage, knowledge, workflows, emit, now, inheritedMode: mode,
      local: mode === 'strictly-local' ? ({ messages, maxTokens }) => context.infer({ messages, maxTokens }) : null });
    const { package: found, usage, reused } = await engine.investigate(problem, { scope, executionId, signal });
    const pack = { ...found, id: 'pkg-' + executionId };
    return { package: pack, usage, reused, ...await queue(pack, scope) };
  };
  const auditor = createAuditor({ collectors, checks: { ...CHECKS, ...checks }, emit, now });
  const audit = async (input, context) => {
    const request = auditRequest(input, registry);
    const { scope, executionId, signal } = contextOf(context, 'audit');
    // No authorizeWrite: an audit asked for by another agent can only read.
    const report = await auditor.audit({ target: request.target, subject: request.subject, claims: request.claims, acceptance: request.acceptance, scope, executionId, signal });
    const pack = buildPackage(report, { scope, subject: request.subject.ref, id: 'pkg-' + executionId, producer: { executionId, mode: 'zero-inference' }, ...(now && { now }) });
    return { report, package: pack, ...await queue(pack, scope) };
  };
  const action = (name, reasoning, execute) => ({ capability: { app: 'jose', action: name, kind: 'read' }, reasoning, retrySafe: true, execute });
  return {
    investigate: action('investigate', 'zero-inference', investigate('zero-inference')),
    audit: action('audit', 'zero-inference', audit),
    ...(local && { investigate_local: action('investigate_local', 'strictly-local', investigate('strictly-local')) }),
  };
}
