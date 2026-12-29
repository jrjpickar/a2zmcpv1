// Independent auditor. It gathers its own evidence through read-only collectors and judges it with deterministic checks.
// The producer's claims, logs and conclusions are untrusted: they are recorded as independent:false and never change a verdict.
import { AUDIT_TARGETS, ContractError, contractId, createTelemetry, validateEvidence, validateFinding, validateScope } from './contracts.mjs';
import { redact, sanitizeUntrusted } from '../intel/safety.mjs';

const MINUTE = 60_000;
const VERDICTS = ['pass', 'fail', 'blocked'];
const bad = message => { throw new ContractError(message); };

// A collector or check is a function (read-only) or { effect, run }. Any effect other than 'read' is treated as a write.
const entryOf = (name, value) => {
  const run = typeof value === 'function' ? value : value?.run;
  if (typeof run !== 'function') return null;
  const effect = value?.effect === undefined || value?.effect === 'read' ? 'read' : 'write';
  return { name, effect, run };
};

// Runs fn with a timeout. The collector gets an AbortSignal so it can stop its own work.
async function withTimeout(fn, { ms, signal }) {
  const ctl = new AbortController();
  let timer, onAbort;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => { ctl.abort(); reject(Object.assign(new Error('timed out'), { code: 'timeout' })); }, ms);
    onAbort = () => { ctl.abort(); reject(Object.assign(new Error('aborted'), { code: 'aborted' })); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  stop.catch(() => {}); // a late rejection after the work finished is not an error
  try {
    return await Promise.race([Promise.resolve().then(() => fn(ctl.signal)), stop]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// Only a reference and the criterion's id and text reach a collector. Never the producer's conclusion.
const subjectRef = subject => {
  if (!subject || typeof subject !== 'object' || typeof subject.kind !== 'string' || typeof subject.ref !== 'string') bad('The subject needs a kind and a ref.');
  if (subject.kind.length > 60 || subject.ref.length > 200) bad('The subject reference is too long.');
  return { kind: subject.kind, ref: subject.ref };
};

export function createAuditor({ collectors = {}, checks = {}, emit = () => {}, now = Date.now } = {}) {
  const collectorMap = new Map(Object.entries(collectors).map(([name, value]) => [name, entryOf(name, value)]));
  const checkMap = new Map(Object.entries(checks).map(([name, value]) => [name, entryOf(name, value)]));

  async function audit({ target, subject, claims = [], acceptance, scope, executionId, signal, authorizeWrite = () => false } = {}) {
    if (!AUDIT_TARGETS.includes(target)) bad('Invalid audit target.');
    const exec = contractId(executionId, 'execution id');
    const sc = validateScope(scope);
    const ref = subjectRef(subject);
    if (!Array.isArray(acceptance) || !acceptance.length || acceptance.length > 20) bad('Give 1 to 20 acceptance criteria.');
    if (!Array.isArray(claims) || claims.length > 40) bad('Claims must be a list of up to 40.');
    const ids = new Set();
    const criteria = acceptance.map(c => {
      const id = contractId(c?.id, 'criterion id');
      if (ids.has(id)) bad('Duplicate criterion id.');
      ids.add(id);
      if (typeof c.text !== 'string' || !c.text.trim() || typeof c.collector !== 'string' || typeof c.check !== 'string') bad('A criterion needs text, a collector and a check.');
      return { id, text: c.text.trim().slice(0, 600), collector: c.collector, check: c.check, options: c.options || {}, maxAgeMs: c.maxAgeMs, timeoutMs: c.timeoutMs };
    });
    const tel = createTelemetry({ sessionId: exec, emit, now });
    const evidence = [];
    const addEvidence = (item) => { const ev = validateEvidence({ ...item, id: 'E' + (evidence.length + 1) }); evidence.push(ev); return ev; };
    const aborted = () => signal?.aborted === true;
    // A throwing authorizer counts as a refusal.
    const allowWrite = async (kind, name, criterion) => { try { return (await authorizeWrite({ kind, name, criterion: criterion.id })) === true; } catch { return false; } };

    async function runCriterion(criterion) {
      const blocked = reason => ({ id: criterion.id, text: criterion.text, verdict: 'blocked', reason, evidenceIds: [], findings: [] });
      if (aborted()) return blocked('aborted');
      const collector = collectorMap.get(criterion.collector), check = checkMap.get(criterion.check);
      if (!collector) return blocked('no collector');
      if (!check) return blocked('no check');
      // A write is refused unless authorizeWrite returns exactly true. Refusal is a block, not a silent skip.
      if (collector.effect === 'write' && !(await allowWrite('collector', collector.name, criterion))) return blocked('write refused');
      if (check.effect === 'write' && !(await allowWrite('check', check.name, criterion))) return blocked('write refused');

      const started = now();
      tel('tool_call_start', { tool: collector.name, toolUseId: criterion.id });
      let observed;
      try {
        // Context separation: the collector sees the subject reference and the criterion's id and text, nothing else.
        observed = await withTimeout(s => collector.run({ subject: ref, criterion: { id: criterion.id, text: criterion.text }, signal: s }), { ms: criterion.timeoutMs ?? 5000, signal });
        tel('tool_call_end', { tool: collector.name, outcome: 'ok', isError: false, durationMs: Math.max(0, now() - started) });
      } catch (error) {
        tel('tool_call_end', { tool: collector.name, outcome: error?.code === 'timeout' ? 'timeout' : 'error', isError: true, durationMs: Math.max(0, now() - started) });
        return blocked(error?.code === 'timeout' ? 'collector timed out' : 'collector failed');
      }
      if (!observed || typeof observed !== 'object' || observed.value === undefined || observed.value === null) return blocked('no data');
      const at = Date.parse(observed.observedAt);
      if (!Number.isFinite(at)) return blocked('missing time');
      if (now() - at > (criterion.maxAgeMs ?? 15 * MINUTE)) return blocked('stale data');
      if (at - now() > MINUTE) return blocked('time is in the future');

      let ev;
      try {
        ev = addEvidence({ kind: observed.kind ?? 'observation', source: String(observed.source || collector.name).slice(0, 500),
          summary: redact(sanitizeUntrusted(observed.summary || 'Observed by ' + collector.name + ' for ' + criterion.id, 1000)).slice(0, 1000),
          observedAt: new Date(at).toISOString(), independent: true });
      } catch { return blocked('bad observation'); }

      let judged;
      try {
        judged = await withTimeout(s => check.run(observed.value, { options: criterion.options, evidence: [ev], criterion: { id: criterion.id, text: criterion.text }, target, now: now(), signal: s }), { ms: criterion.timeoutMs ?? 5000, signal });
      } catch (error) {
        return { ...blocked(error?.code === 'timeout' ? 'check timed out' : 'check failed'), evidenceIds: [ev.id] };
      }
      const verdict = VERDICTS.includes(judged?.verdict) ? judged.verdict : 'blocked';
      // A malformed finding means the check is broken. Its criterion is blocked; the other criteria still run.
      let findings;
      try {
        findings = Array.isArray(judged?.findings) ? judged.findings.map(f => validateFinding({ ...f, target: f.target || target })) : [];
      } catch {
        return { ...blocked('check failed'), evidenceIds: [ev.id] };
      }
      return { id: criterion.id, text: criterion.text, verdict, reason: String(judged?.reason || verdict).slice(0, 300), evidenceIds: [ev.id], findings, evidence: ev };
    }

    const results = [];
    for (const criterion of criteria) results.push(await runCriterion(criterion));

    // Producer claims are recorded as untrusted evidence. They are compared with the independent verdict, never used to set it.
    const producerClaims = claims.map((claim, i) => {
      const says = claim?.says;
      if (!['pass', 'fail'].includes(says)) bad('A producer claim must say pass or fail.');
      const id = contractId(claim.id, 'claim id');
      const text = redact(sanitizeUntrusted(claim.text || '', 300)).slice(0, 300);
      const ev = validateEvidence({ id: 'P' + (i + 1), kind: 'observation', source: 'producer', summary: text || 'Producer claim ' + id, observedAt: new Date(now()).toISOString(), independent: false });
      evidence.push(ev);
      return { id, text, says, criterion: claim.criterion, evidenceId: ev.id };
    });

    // A mismatch is a finding that shows both values. Independent evidence is needed for it to be confirmed.
    const mismatches = [];
    for (const claim of producerClaims) {
      const result = results.find(r => r.id === claim.criterion);
      if (!result || result.verdict === 'blocked' || result.verdict === claim.says) continue;
      const criterion = criteria.find(c => c.id === result.id);
      const claimEv = evidence.find(e => e.id === claim.evidenceId);
      const ownEv = result.evidence ? [result.evidence] : [];
      mismatches.push(validateFinding({
        id: result.id + '.claim.' + claim.id, target, severity: claim.says === 'pass' ? 'high' : 'medium', status: 'confirmed',
        title: 'Producer claim disagrees with independent evidence',
        detail: 'The producer says ' + claim.says + ' for ' + result.id + '. Independent evidence says ' + result.verdict + ': ' + result.reason + '.',
        evidence: [...ownEv, claimEv],
        reproduce: ['Run collector ' + criterion.collector + ' for criterion ' + result.id + '.', 'Run check ' + criterion.check + ' on the result.'],
        remediation: ['Correct the producer claim, or fix the work so ' + result.id + ' gives the claimed result.'],
        acceptance: ['Criterion ' + result.id + ' and the producer claim give the same verdict on a fresh run.'],
      }));
    }

    // Overall pass needs every criterion to pass. A fail beats a block, and missing evidence is never a pass.
    const verdict = !results.length ? 'blocked' : results.some(r => r.verdict === 'fail') ? 'fail' : results.some(r => r.verdict === 'blocked') ? 'blocked' : 'pass';
    tel('agent_complete', { name: 'auditor', outcome: verdict });
    const findings = [...results.flatMap(r => r.findings), ...mismatches];
    return {
      target, scope: sc, executionId: exec, verdict,
      criteria: results.map(({ evidence, findings, ...rest }) => ({ ...rest, findingIds: findings.map(f => f.id) })),
      findings, evidence, producerClaims,
    };
  }
  return { audit };
}
