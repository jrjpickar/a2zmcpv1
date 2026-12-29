// Hand-off from Jose's audit to Donut. Jose keeps no organizational memory: this module builds a package,
// splits it into facts and hypotheses, and holds a small outbox until Donut acknowledges each package.
import { createHash } from 'node:crypto';
import { update } from '../jarvis-memory.mjs';
import { ContractError, REASONING_MODES, problemSignature, validatePackage, validateScope, verifiedClaims } from './contracts.mjs';

const DAY = 86_400_000;
const KEY = 'jose-outbox';
const bad = message => { throw new ContractError(message); };
const refuseRestricted = () => { throw new ContractError('Restricted material is not sent to Donut.', 'restricted', 403); };

// Same content, same text. Used for the package id and the outbox content hash.
const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
  : JSON.stringify(v);
const sha256 = text => createHash('sha256').update(text).digest('hex');


// Confidence is set by what was proved: a clean pass is high, a suspicion is low, and a block means missing evidence.
const CONFIDENCE = { verified: 0.9, refuted: 0.9, hypothesis: 0.4, unresolved: 0.2 };

// A list with a limit keeps its first items. The rest are named in uncertainties, never dropped silently.
function fit(items, max, label, uncertainties) {
  if (items.length <= max) return items;
  const first = items[max], shown = typeof first === 'string' ? first : String(first.check ?? '');
  uncertainties.push(label + ' not carried: ' + (items.length - max) + ' more, first left out: ' + shown.slice(0, 200));
  return items.slice(0, max);
}
// Text over the contract's line limit is cut and said so.
const line = (text, uncertainties, label) => {
  if (text.length <= 600) return text;
  uncertainties.push(label + ' cut to 600 characters.');
  return text.slice(0, 600);
};

// input: an audit result from createAuditor().audit, or an array of findings.
// opts: { scope, producer: { executionId, mode, provider, model }, problem, domain, classification, workflow, id, now }
export function buildPackage(input, opts = {}) {
  if (!opts.scope) bad('A scope is required.');
  const isResult = input && !Array.isArray(input);
  const findings = isResult ? input.findings || [] : input;
  if (!Array.isArray(findings)) bad('Give an audit result or a list of findings.');
  const target = isResult ? input.target : findings[0]?.target;
  if (!target) bad('The audit target is missing.');
  const criteria = isResult ? input.criteria || [] : [];
  const executionId = opts.producer?.executionId || input?.executionId;
  const uncertainties = [], strategies = [], diagnostics = [], verification = [], failureConditions = [];

  // Evidence is kept by content, under new package ids. Two audits can both call their proof E1 without mixing it.
  const evidence = [], internedBy = new Map();
  const intern = item => {
    const { id, ...content } = item;
    const key = stable(content);
    if (!internedBy.has(key)) {
      const packageId = 'V' + (evidence.length + 1);
      evidence.push({ ...item, id: packageId });
      internedBy.set(key, packageId);
    }
    return internedBy.get(key);
  };
  const auditEvidence = new Map((isResult ? input.evidence || [] : []).map(e => [e.id, e]));

  const claims = [];
  const add = (text, status, evidenceIds) => {
    const id = 'K' + (claims.length + 1);
    if (text.length > 1000) uncertainties.push(id + ' text cut to 1000 characters.');
    claims.push({ id, text: text.slice(0, 1000), status, confidence: CONFIDENCE[status] ?? 0.5, evidence: evidenceIds });
  };
  // A failed criterion is a verified defect: the fact is that it does not hold. Only the claim itself can be refuted.
  // With opts.subject, each claim names the subject that was checked, e.g. "source:dispatch: ...".
  const label = opts.subject ? opts.subject + ': ' : null;
  for (const c of criteria) {
    const ids = (c.evidenceIds || []).map(id => intern(auditEvidence.get(id) || bad('A criterion cites missing evidence.')));
    if (c.verdict === 'pass') add(label ? label + c.text : 'Criterion ' + c.id + ' holds: ' + c.text, 'verified', ids);
    else if (c.verdict === 'fail') add(label ? label + 'does not hold: ' + c.reason + ' (criterion: ' + c.text + ')' : 'Criterion ' + c.id + ' does not hold: ' + c.reason, 'verified', ids);
    else add(label ? label + 'is unresolved: ' + c.reason + ' (criterion: ' + c.text + ')' : 'Criterion ' + c.id + ' is unresolved: ' + c.reason, 'unresolved', ids);
    if (c.verdict === 'blocked') {
      diagnostics.push({ check: line(c.text, uncertainties, 'Diagnostic for ' + c.id), expect: 'Independent evidence is available and fresh (' + c.reason + ').' });
      uncertainties.push(c.id + ': ' + c.reason);
    }
    if (c.verdict === 'fail') failureConditions.push(line(c.id + ' fails: ' + c.reason, uncertainties, 'Failure condition for ' + c.id));
    if (c.verdict !== 'blocked') verification.push('Re-run ' + c.id + ' with its collector and check.');
  }
  // Each finding carries its severity, its steps, its remedy and its acceptance criteria.
  for (const f of findings) {
    const ids = (f.evidence || []).map(intern);
    // A suspicion without independent proof stays a hypothesis. Only confirmed findings may become facts.
    const status = { confirmed: 'verified', suspected: 'hypothesis', cleared: 'refuted', blocked: 'unresolved' }[f.status];
    add((label || '') + '[' + f.severity + '] ' + f.title + ': ' + f.detail, status, ids);
    for (const step of f.reproduce) diagnostics.push({ check: line(f.id + ' reproduce: ' + step, uncertainties, 'Reproduce step of ' + f.id), expect: line('Gives the result described in ' + f.id + ': ' + f.title, uncertainties, 'Expected result of ' + f.id) });
    for (const step of f.remediation) strategies.push(line(f.id + ' remedy: ' + step, uncertainties, 'Remedy of ' + f.id));
    for (const step of f.acceptance) verification.push(line(f.id + ' accepted when: ' + step, uncertainties, 'Acceptance of ' + f.id));
  }
  if (!claims.length) bad('A package needs at least one claim.');

  const cited = new Set(claims.flatMap(c => c.evidence));
  const blocked = criteria.filter(c => c.verdict === 'blocked');
  const counts = ['pass', 'fail', 'blocked'].map(v => criteria.filter(c => c.verdict === v).length);
  // A given problem keeps its own domain. The target is the domain only for a generated statement.
  const generated = !opts.problem;
  let statement = generated ? target + ' audit: ' + (findings.length ? findings.map(f => f.title).join('; ') : 'no defects found') : opts.problem;
  if (statement.length > 2000) { uncertainties.push('Problem statement cut to 2000 characters.'); statement = statement.slice(0, 2000); }
  const domain = generated ? target : opts.domain || 'general';
  const pkg = {
    version: 1, kind: 'intelligence', createdAt: new Date(opts.now ?? Date.now()).toISOString(),
    producer: { agent: 'jose', executionId, mode: REASONING_MODES.includes(opts.producer?.mode) ? opts.producer.mode : 'strictly-local', provider: opts.producer?.provider, model: opts.producer?.model },
    scope: opts.scope, classification: opts.classification || 'internal',
    problem: { statement, signature: problemSignature(statement, { domain }) },
    evidence: [...cited].map(id => evidence.find(e => e.id === id) || bad('A claim cites missing evidence.')),
    claims,
    reasoningSummary: 'Independent checks for ' + target + ': ' + counts[0] + ' pass, ' + counts[1] + ' fail, ' + counts[2] + ' blocked. Verdicts come from collected evidence, not from the producer.',
    causes: [], decisionCriteria: fit(criteria.map(c => line(c.text, uncertainties, 'Criterion ' + c.id)), 20, 'decision criteria', uncertainties), strategies: fit(strategies, 20, 'strategies', uncertainties),
    diagnostics: fit(diagnostics, 20, 'diagnostics', uncertainties),
    failureConditions: fit(failureConditions, 20, 'failure conditions', uncertainties),
    verification: fit(verification, 20, 'verification', uncertainties),
    applicability: { appliesWhen: ['Target ' + target], notWhen: [] },
    confidence: blocked.length ? 0.3 : findings.some(f => f.status === 'suspected') ? 0.5 : 0.9,
    workflow: opts.workflow || null,
    uncertainties: uncertainties.length > 20 ? [...uncertainties.slice(0, 19), (uncertainties.length - 19) + ' more uncertainties not carried.'] : uncertainties,
  };
  // The id is the content, not the time: createdAt is left out, so the same audit packaged later keeps its id.
  pkg.id = opts.id || 'pkg-' + sha256(stable([target, executionId, statement, opts.scope, claims.map(c => [c.text, c.status, c.evidence])])).slice(0, 24);
  return validatePackage(pkg, { scope: opts.scope });
}

// Donut gets facts only from verified claims. Hypotheses and unresolved items are kept apart and never stored as facts.
export function packageForDonut(pack, { scope } = {}) {
  if (!scope) bad('A scope is required.');
  const clean = validatePackage(pack, { scope });
  if (clean.classification === 'restricted') refuseRestricted();
  const facts = verifiedClaims(clean).map(c => ({ id: c.id, text: c.text, confidence: c.confidence, evidence: c.evidence, applicability: clean.applicability }));
  const hypotheses = clean.claims.filter(c => c.status !== 'verified').map(c => ({ id: c.id, text: c.text, status: c.status, confidence: c.confidence, evidence: c.evidence }));
  // Monitors are deterministic checks Donut can run itself. No model is involved.
  const monitors = [
    ...clean.diagnostics.map(d => ({ check: d.check, expect: d.expect, source: 'diagnostic' })),
    ...clean.verification.map(check => ({ check, expect: 'passes', source: 'verification' })),
  ];
  // A workflow is a suggestion. Donut must validate and register it itself.
  const workflow = clean.workflow ? { ...clean.workflow, status: 'suggested' } : null;
  return { package: clean, facts, hypotheses, monitors, workflow };
}

// Retries only a lost write race (409). Each try re-reads the outbox, so concurrent puts all land.
async function locked(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (error) {
      if (error?.agentStatus !== 409 || attempt >= 500) throw error;
      await new Promise(resolve => setImmediate(resolve));
    }
  }
}

// A small hand-off queue, not a memory. A body is kept only while pending; after an acknowledgement or expiry
// only id, hash and status remain. A full queue refuses new items. It never drops unread ones.
export function createOutbox({ store, now = Date.now, ttlMs = 14 * DAY, maxPending = 50, maxBodyBytes = 64 * 1024, maxRecords = 500 } = {}) {
  if (!store) bad('A store is required.');
  // Every operation runs inside one conditional read-modify-write, so concurrent writers cannot lose an item.
  const change = mutate => locked(() => update(store, KEY, () => ({ items: {} }), data => {
    prune(data.items, now());
    return mutate(data.items);
  })).then(({ result }) => result);

  // Pending items past expiry are marked expired and their bodies removed. Old records are trimmed, oldest first.
  function prune(items, t) {
    for (const entry of Object.values(items)) {
      if (entry.status === 'pending' && Date.parse(entry.expiresAt) <= t) { entry.status = 'expired'; delete entry.body; }
    }
    const records = Object.values(items).filter(entry => entry.status !== 'pending').sort((a, b) => a.at.localeCompare(b.at));
    for (const entry of records.slice(0, Math.max(0, records.length - maxRecords))) delete items[entry.id];
  }

  return {
    // Same id and same content: duplicate, nothing stored twice. Same id and other content: conflict.
    async put(pack) {
      const clean = validatePackage(pack);
      if (clean.classification === 'restricted') refuseRestricted();
      const body = JSON.stringify(clean);
      if (body.length > maxBodyBytes) throw new ContractError('The package is too large for the outbox.', 'too_large', 413);
      // createdAt is not content: the same audit packaged later must not look like a conflict.
      const { createdAt, ...content } = clean;
      const hash = sha256(stable(content));
      return change(items => {
        const at = new Date(now()).toISOString();
        const existing = items[clean.id];
        if (existing) {
          if (existing.hash !== hash) throw new ContractError('Another package already uses this id.', 'conflict', 409);
          return { id: clean.id, hash, status: existing.status, duplicate: true };
        }
        if (Object.values(items).filter(entry => entry.status === 'pending').length >= maxPending)
          throw new ContractError('The outbox is full. Wait for Donut to acknowledge pending packages.', 'outbox_full', 429);
        items[clean.id] = { id: clean.id, hash, scope: clean.scope, status: 'pending', at, expiresAt: new Date(now() + ttlMs).toISOString(), body: clean };
        return { id: clean.id, hash, status: 'pending', duplicate: false };
      });
    },

    // Pending packages for one scope only. Read-only: an item past expiry is left out even before a write marks it.
    async list(scope) {
      const own = validateScope(scope);
      const entry = await store.getWithMetadata(KEY, { type: 'json' });
      const t = now();
      return Object.values(entry?.data?.items || {})
        .filter(e => e.status === 'pending' && Date.parse(e.expiresAt) > t && e.scope.organization === own.organization && e.scope.project === own.project)
        .sort((a, b) => a.at.localeCompare(b.at))
        .map(e => ({ id: e.id, hash: e.hash, package: structuredClone(e.body) }));
    },

    // What is stored under an id: its scope and status, never the body. The host uses it to explain a conflict.
    async peek(id) {
      const entry = (await store.getWithMetadata(KEY, { type: 'json' }))?.data?.items?.[id];
      if (!entry) return null;
      const status = entry.status === 'pending' && Date.parse(entry.expiresAt) <= now() ? 'expired' : entry.status;
      return { id, hash: entry.hash, status, scope: entry.scope };
    },

    // Donut's receipt. The body is deleted at once; id, hash and receipt status remain.
    // The scope is required: a package of another scope is not found, even with its right id.
    async acknowledge(scope, id, receipt) {
      const own = validateScope(scope);
      if (!['accepted', 'rejected'].includes(receipt)) bad('The receipt must be accepted or rejected.');
      return change((items) => {
        const entry = items[id];
        if (!entry || entry.scope.organization !== own.organization || entry.scope.project !== own.project) throw new ContractError('Unknown package.', 'not_found', 404);
        if (entry.status === 'expired') throw new ContractError('The package expired before it was acknowledged.', 'expired', 410);
        if (entry.status === receipt) return { id, hash: entry.hash, status: receipt, duplicate: true };
        if (entry.status !== 'pending') throw new ContractError('Already acknowledged with another receipt.', 'conflict', 409);
        entry.status = receipt;
        delete entry.body;
        return { id, hash: entry.hash, status: receipt, duplicate: false };
      });
    },
  };
}
