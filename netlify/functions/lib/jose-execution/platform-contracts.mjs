// Shared server-side contracts. Values supplied by a client never establish identity or grants.
import { createHash } from 'node:crypto';

export class PlatformContractError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const REASONING_MODES = Object.freeze(['auto', 'strictly-local', 'zero-inference', 'deep']);
export const CAPABILITY_KINDS = Object.freeze(['read', 'write', 'delegate', 'voice', 'artifact']);
export const TRANSFER_CLASSES = Object.freeze(['public', 'internal', 'restricted']);
export const VOICE_WORKER_STATES = Object.freeze(['idle', 'running', 'completed', 'failed', 'cancelled']);
const bad = (message) => { throw new PlatformContractError('bad_contract', message); };
const denied = (message) => { throw new PlatformContractError('permission_denied', message, 403); };
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const id = (v, field = 'id') => {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(v)) bad(`Invalid ${field}.`);
  return v;
};
const member = (v, options, field) => { if (!options.includes(v)) bad(`Invalid ${field}.`); return v; };
const integer = (v, field, max = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(v) || v < 0 || v > max) bad(`Invalid ${field}.`);
  return v;
};
const object = (v) => { if (!record(v)) bad('Expected an object.'); return v; };
const list = (v, fn, field, max = 100) => {
  if (!Array.isArray(v) || v.length > max) bad(`Invalid ${field}.`);
  return v.map(fn);
};

// Construct from the authenticated server profile only.
export function validateIdentity(value) {
  const v = object(value);
  if (v.disabled === true) denied('Identity is disabled.');
  return { id: id(v.id, 'identity'), role: member(v.role, ['owner', 'member'], 'role') };
}

export function validateCapability(value) {
  const v = object(value);
  return { app: id(v.app, 'app'), action: id(v.action, 'action'), kind: member(v.kind, CAPABILITY_KINDS, 'capability kind') };
}

// Grants are supplied by the server policy store. Even owners require an explicit grant.
export function authorize({ identity, capability, grants, approved = false } = {}) {
  const principal = validateIdentity(identity);
  const requested = validateCapability(capability);
  if (!Array.isArray(grants)) denied('No capability grant.');
  const grant = grants.find((g) => record(g) && g.identity === principal.id && g.app === requested.app &&
    g.action === requested.action && g.kind === requested.kind && g.enabled === true);
  if (!grant) denied('No capability grant.');
  // Writes always require a server-verified approval, regardless of grant settings.
  if ((requested.kind === 'write' || grant.requiresApproval !== false) && approved !== true) denied('Approval required.');
  return { identity: principal.id, ...requested };
}

export function validateReasoningMode(value) {
  return member(value, REASONING_MODES, 'reasoning mode');
}

// A child receives an explicit subset of the parent's permissions and remaining budget.
export function validateDelegation({ parent, child, capabilities, parentCapabilities, depth = 0 } = {}) {
  const from = validateIdentity(parent);
  const to = validateIdentity(child);
  if (depth !== 0 || from.id === to.id) denied('Recursive or self delegation is blocked.');
  const allowed = list(parentCapabilities, validateCapability, 'parent capabilities');
  if (!allowed.some((c) => c.kind === 'delegate')) denied('Delegation capability required.');
  const requested = list(capabilities, validateCapability, 'capabilities');
  if (requested.some((c) => c.kind === 'delegate' || !allowed.some((a) => a.app === c.app && a.action === c.action && a.kind === c.kind))) {
    denied('Delegation exceeds parent capabilities.');
  }
  return { parent: from.id, child: to.id, depth: 1, capabilities: requested };
}

export function validateBudget(value) {
  const v = object(value);
  return { tokens: integer(v.tokens, 'tokens'), calls: integer(v.calls, 'calls'), milliseconds: integer(v.milliseconds, 'milliseconds') };
}

export function consumeBudget(budget, usage) {
  const remaining = validateBudget(budget);
  const used = validateBudget(usage);
  for (const key of Object.keys(remaining)) {
    if (used[key] > remaining[key]) throw new PlatformContractError('budget_exceeded', 'Execution budget exceeded.', 429);
    remaining[key] -= used[key];
  }
  return remaining;
}

// Transfer is explicit and field-scoped. Restricted data cannot leave its source app.
export function validateIntelligenceTransfer(value, { allowedFields = [], allowInternal = false } = {}) {
  const v = object(value);
  const source = id(v.source, 'source');
  const target = id(v.target, 'target');
  const classification = member(v.classification, TRANSFER_CLASSES, 'classification');
  if (classification === 'restricted' || (classification === 'internal' && allowInternal !== true)) denied('Transfer classification is not allowed.');
  const fields = list(v.fields, (f) => id(f, 'field'), 'fields');
  if (!Array.isArray(allowedFields) || fields.some((f) => !allowedFields.includes(f))) denied('Transfer field is not allowed.');
  return { source, target, classification, fields: [...new Set(fields)] };
}

// Artifact references contain metadata only. Content and storage paths remain in the artifact store.
export function validateArtifact(value) {
  const v = object(value);
  if (typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)) bad('Invalid artifact digest.');
  return { id: id(v.id, 'artifact id'), owner: id(v.owner, 'artifact owner'), sha256: v.sha256,
    size: integer(v.size, 'artifact size'), mediaType: member(v.mediaType, ['text/plain', 'application/json', 'text/markdown', 'audio/wav'], 'media type') };
}

export const artifactDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function validateVoiceWorker(value) {
  const v = object(value);
  return { id: id(v.id, 'worker id'), identity: id(v.identity, 'identity'), state: member(v.state, VOICE_WORKER_STATES, 'worker state') };
}

// Only operational metadata is emitted. Never include prompts, transcripts, arguments or errors.
export function validateTelemetry(value) {
  const v = object(value);
  return { event: id(v.event, 'event'), identity: id(v.identity, 'identity'),
    durationMs: integer(v.durationMs, 'duration'), status: member(v.status, ['ok', 'error', 'denied', 'cancelled'], 'status') };
}
