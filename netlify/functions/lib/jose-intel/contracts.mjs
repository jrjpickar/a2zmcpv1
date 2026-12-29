// Jose intelligence contracts, version 1. Pure validation: no storage, network or model calls.
// Donut owns organizational memory. A package is a proposal to Donut, never a write into it.
// Every validator returns a clean copy with only the listed fields, or throws ContractError.
import { createHash } from 'node:crypto';
import { containsSecret } from '../intel/safety.mjs';

export const CONTRACT_VERSION = 1;
export const REASONING_MODES = Object.freeze(['auto', 'strictly-local', 'zero-inference', 'deep']);
export const CLAIM_STATUS = Object.freeze(['verified', 'hypothesis', 'refuted', 'unresolved']);
export const EVIDENCE_KINDS = Object.freeze(['test', 'command', 'data', 'telemetry', 'document', 'web', 'knowledge', 'observation']);
export const CLASSIFICATIONS = Object.freeze(['public', 'internal', 'restricted']);
export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low', 'info']);
export const FINDING_STATUS = Object.freeze(['confirmed', 'suspected', 'cleared', 'blocked']);
export const AUDIT_TARGETS = Object.freeze(['execution', 'workflow', 'implementation', 'mcp', 'integration', 'security', 'data', 'infrastructure', 'proposal']);
// What the person sees. Worker names, hosts and errors belong in the settings diagnostics only.
export const VOICE_STATES = Object.freeze(['primary', 'backup', 'reconnecting', 'unavailable']);
// Same event names as Donut's vendored Agent Flow and Jose Codex's jose-delegation.mjs.
export const EVENT_TYPES = Object.freeze(['agent_spawn', 'agent_complete', 'agent_idle', 'tool_call_start', 'tool_call_end', 'model_detected', 'context_update', 'permission_requested']);

export class ContractError extends Error {
  constructor(message, code = 'bad_contract', status = 400) { super(message); this.name = 'ContractError'; this.code = code; this.status = status; }
}
const bad = message => { throw new ContractError(message); };
const denied = message => { throw new ContractError(message, 'permission_denied', 403); };
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
// Private model reasoning is never part of a package, whatever a producer calls it.
const PRIVATE = /^(?:chain_?of_?thought|cot|thinking|thoughts|scratch_?pad|raw_?reasoning|reasoning_?content|internal_?monologue)$/i;

const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
function record(v, field, allowed) {
  if (!isRecord(v)) bad(field + ' must be an object.');
  for (const key of Object.keys(v)) {
    if (PRIVATE.test(key)) throw new ContractError('Private reasoning cannot be stored or sent.', 'private_reasoning', 422);
    if (!allowed.includes(key)) bad(field + ' has an unknown field: ' + key.slice(0, 40) + '.');
  }
  return v;
}
export const contractId = (v, field = 'id') => (typeof v === 'string' && ID.test(v) ? v : bad('Invalid ' + field + '.'));
const member = (v, options, field) => (options.includes(v) ? v : bad('Invalid ' + field + '.'));
function text(v, field, max, { optional = false } = {}) {
  if (optional && (v === undefined || v === null || v === '')) return '';
  if (typeof v !== 'string' || !v.trim() || v.length > max) bad('Invalid ' + field + '.');
  if (containsSecret(v)) throw new ContractError('Credentials cannot be stored in ' + field + '.', 'secret', 422);
  return v.trim();
}
function list(v, field, max, fn) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) bad('Invalid ' + field + '.');
  return v.map((item, i) => fn(item, field + ' ' + (i + 1)));
}
const lines = (v, field, max = 20) => list(v, field, max, (item, name) => text(item, name, 600));
const ratio = (v, field) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : bad('Invalid ' + field + '.'));
const when = (v, field) => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : bad('Invalid ' + field + '.'));
const unique = (items, field) => { if (new Set(items.map(item => item.id)).size !== items.length) bad('Duplicate ' + field + ' id.'); return items; };
const optionalText = (v, field, max) => { const clean = text(v, field, max, { optional: true }); return clean || null; };

export function validateScope(value) {
  const v = record(value, 'scope', ['organization', 'project']);
  return { organization: contractId(v.organization, 'organization'), project: contractId(v.project, 'project') };
}
// The host passes the scope of the signed-in caller. A package from another company or project is refused, not filtered.
export function assertScope(value, expected) {
  const scope = validateScope(value), own = validateScope(expected);
  if (scope.organization !== own.organization || scope.project !== own.project) denied('That belongs to another organization or project.');
  return scope;
}

// independent: true means the evidence was gathered by the verifier itself, not copied from the work under review.
export function validateEvidence(value, field = 'evidence') {
  const v = record(value, field, ['id', 'kind', 'source', 'summary', 'observedAt', 'independent', 'sha256']);
  if (v.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(v.sha256)) bad('Invalid evidence digest.');
  if (typeof v.independent !== 'boolean') bad(field + ' must say if it is independent.');
  return { id: contractId(v.id, field + ' id'), kind: member(v.kind, EVIDENCE_KINDS, 'evidence kind'), source: text(v.source, field + ' source', 500),
    summary: text(v.summary, field + ' summary', 1000), observedAt: when(v.observedAt, field + ' time'), independent: v.independent, ...(v.sha256 ? { sha256: v.sha256 } : {}) };
}
// Earlier knowledge and the word of the party under review can support a hypothesis. Alone, they never verify it.
export const canVerify = evidence => evidence.independent === true && evidence.kind !== 'knowledge';

const citations = (v, evidence, field) => list(v, field, 20, id => (evidence.some(item => item.id === id) ? id : bad(field + ' cites missing evidence.')));

export function validatePackage(value, { scope } = {}) {
  const v = record(value, 'package', ['version', 'kind', 'id', 'createdAt', 'producer', 'scope', 'classification', 'problem', 'evidence', 'claims',
    'reasoningSummary', 'causes', 'decisionCriteria', 'strategies', 'diagnostics', 'failureConditions', 'verification', 'applicability', 'confidence', 'workflow', 'uncertainties']);
  if (v.version !== CONTRACT_VERSION || v.kind !== 'intelligence') bad('Unsupported package version.');
  const p = record(v.producer, 'producer', ['agent', 'executionId', 'mode', 'provider', 'model']);
  const problem = record(v.problem, 'problem', ['statement', 'signature']);
  const evidence = unique(list(v.evidence, 'evidence', 40, validateEvidence), 'evidence');
  const claims = unique(list(v.claims, 'claims', 40, (item, field) => {
    const c = record(item, field, ['id', 'text', 'status', 'confidence', 'evidence']);
    const cited = citations(c.evidence, evidence, field);
    const status = member(c.status, CLAIM_STATUS, 'claim status');
    if (['verified', 'refuted'].includes(status) && !evidence.some(e => cited.includes(e.id) && canVerify(e)))
      throw new ContractError('A ' + status + ' claim needs independent evidence.', 'unverified', 422);
    return { id: contractId(c.id, field + ' id'), text: text(c.text, field, 1000), status, confidence: ratio(c.confidence, field + ' confidence'), evidence: cited };
  }), 'claim');
  if (!claims.length) bad('A package needs at least one claim.');
  const known = id => (claims.some(c => c.id === id) ? id : bad('A cause names a missing claim.'));
  const applies = record(v.applicability, 'applicability', ['appliesWhen', 'notWhen']);
  const readWorkflow = () => {
    const w = record(v.workflow, 'workflow', ['name', 'status', 'steps']);
    if (w.status !== undefined && w.status !== 'suggested') bad('A workflow can only be suggested.');
    const steps = list(w.steps, 'workflow steps', 32, (item, field) => {
      const s = record(item, field, ['action', 'detail', 'expect']);
      return { action: contractId(s.action, field + ' action'), detail: text(s.detail, field + ' detail', 600), expect: text(s.expect, field + ' result', 600) };
    });
    if (!steps.length) bad('A workflow needs steps.');
    // Always a suggestion. Donut validates and registers workflows; a package cannot say it is already approved.
    return { name: contractId(w.name, 'workflow name'), status: 'suggested', steps };
  };
  return {
    version: CONTRACT_VERSION, kind: 'intelligence', id: contractId(v.id, 'package id'), createdAt: when(v.createdAt, 'package time'),
    producer: { agent: p.agent === 'jose' ? 'jose' : bad('Invalid producer.'), executionId: contractId(p.executionId, 'execution id'), mode: member(p.mode, REASONING_MODES, 'reasoning mode'),
      provider: optionalText(p.provider, 'provider', 80), model: optionalText(p.model, 'model', 120) },
    scope: scope ? assertScope(v.scope, scope) : validateScope(v.scope),
    classification: member(v.classification, CLASSIFICATIONS, 'classification'),
    problem: { statement: text(problem.statement, 'problem', 2000), signature: contractId(problem.signature, 'problem signature') },
    evidence, claims, reasoningSummary: text(v.reasoningSummary, 'reasoning summary', 1200),
    causes: list(v.causes, 'causes', 20, (item, field) => { const c = record(item, field, ['cause', 'effect']); return { cause: known(c.cause), effect: known(c.effect) }; }),
    decisionCriteria: lines(v.decisionCriteria, 'decision criteria'), strategies: lines(v.strategies, 'strategies'),
    diagnostics: list(v.diagnostics, 'diagnostics', 20, (item, field) => { const d = record(item, field, ['check', 'expect']); return { check: text(d.check, field, 600), expect: text(d.expect, field + ' result', 600) }; }),
    failureConditions: lines(v.failureConditions, 'failure conditions'), verification: lines(v.verification, 'verification'),
    applicability: { appliesWhen: lines(applies.appliesWhen, 'applies when'), notWhen: lines(applies.notWhen, 'not when') },
    confidence: ratio(v.confidence, 'confidence'), workflow: v.workflow == null ? null : readWorkflow(), uncertainties: lines(v.uncertainties, 'uncertainties'),
  };
}
// Only these may be stored as facts. Everything else is context that still needs proof.
export const verifiedClaims = pack => pack.claims.filter(claim => claim.status === 'verified');

export function validateFinding(value, field = 'finding') {
  const v = record(value, field, ['id', 'target', 'severity', 'status', 'title', 'detail', 'evidence', 'reproduce', 'remediation', 'acceptance']);
  const evidence = unique(list(v.evidence, 'evidence', 20, validateEvidence), 'evidence');
  const status = member(v.status, FINDING_STATUS, 'finding status');
  const finding = { id: contractId(v.id, field + ' id'), target: member(v.target, AUDIT_TARGETS, 'audit target'), severity: member(v.severity, SEVERITIES, 'severity'), status,
    title: text(v.title, field + ' title', 200), detail: text(v.detail, field + ' detail', 2000), evidence,
    reproduce: lines(v.reproduce, 'reproduce steps'), remediation: lines(v.remediation, 'remediation'), acceptance: lines(v.acceptance, 'acceptance criteria') };
  if (['confirmed', 'cleared'].includes(status) && !evidence.some(canVerify)) throw new ContractError('A ' + status + ' finding needs independent evidence.', 'unverified', 422);
  if (status === 'confirmed' && (!finding.reproduce.length || !finding.remediation.length || !finding.acceptance.length))
    bad('A confirmed finding needs steps to reproduce, a remedy and acceptance criteria.');
  return finding;
}

// The same problem worded with other numbers, ids or dates gets the same signature, so Donut can find an earlier answer.
export function problemSignature(statement, { domain = 'general' } = {}) {
  const words = String(statement || '').toLowerCase().replace(/\b[0-9a-f]{8,}\b/g, ' ').replace(/[^a-z\s]/g, ' ').split(/\s+/)
    .filter(word => word.length > 2 && !/^(?:the|and|for|with|from|that|this|was|are|has|have|had|why|how|what|when|does|did|not|our|its|can|you)$/.test(word));
  const stems = [...new Set(words.map(word => word.replace(/(?:ing|ed|es|s)$/, '')))].sort();
  return contractId(domain, 'domain') + ':' + createHash('sha256').update(stems.join(' ')).digest('hex').slice(0, 24);
}

const TOKENS = v => (Number.isSafeInteger(v) && v >= 0 ? v : undefined);
// Metadata only: ids, names, states and measured counts. A field with any other name is dropped, so no prompt or answer can leak.
// A count that was not measured stays absent. It is never sent as zero.
export function createTelemetry({ sessionId, emit = () => {}, now = Date.now } = {}) {
  const session = contractId(sessionId, 'execution id');
  const label = v => (typeof v === 'string' && ID.test(v) ? v : undefined);
  return function event(type, data = {}) {
    if (!EVENT_TYPES.includes(type)) bad('Unknown event type.');
    const payload = Object.fromEntries(Object.entries({ name: label(data.name), agent: label(data.agent) || (type.startsWith('agent_') ? undefined : 'jose'), parent: label(data.parent),
      tool: label(data.tool), toolUseId: label(data.toolUseId), model: label(data.model), provider: label(data.provider), mode: REASONING_MODES.includes(data.mode) ? data.mode : undefined,
      state: label(data.state), artifactId: label(data.artifactId), outcome: label(data.outcome), tokens: TOKENS(data.tokens), durationMs: TOKENS(data.durationMs),
      isError: typeof data.isError === 'boolean' ? data.isError : undefined }).filter(([, v]) => v !== undefined));
    const entry = { type, sessionId: session, time: now(), payload };
    try { emit(entry); } catch { /* telemetry never breaks the work */ }
    return entry;
  };
}
