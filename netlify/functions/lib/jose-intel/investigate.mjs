// Investigation engine. Order: validated knowledge, reuse of known checks, deterministic tests,
// research (public data only), then a model only while nothing is verified.
// A model claim is always a hypothesis. Only a passing test that states independent evidence verifies a claim.
import { randomUUID } from 'node:crypto';
import { CONTRACT_VERSION, ContractError, assertScope, createTelemetry, contractId, problemSignature, validatePackage, validateScope } from './contracts.mjs';
import { bounded, createPolicy, narrowMode } from './policy.mjs';
import { compareEvidence, decompose, nextTest, rankHypotheses } from './strategies.mjs';
import { UNTRUSTED_RULE, containsSecret, redact, sanitizeUntrusted } from '../intel/safety.mjs';
import { clip } from '../intel/text.mjs';

// Fixed by status. The test decides the status, so no model guess sets a confidence.
const CONFIDENCE = Object.freeze({ verified: 0.9, refuted: 0.9, hypothesis: 0.3, unresolved: 0 });
const MAX_TESTS = 35; // leaves room under the contract's 40-evidence cap for up to 5 web items
const MODEL_TOKENS = 300;
const MAX_HYPOTHESES = 3;
const MAX_WEB = 5;
// Same freshness limit as the auditor. A test may declare its own maxAgeMs.
const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
const TIME_REASON = {
  missing: 'no observation time',
  invalid: 'observation time is not a valid date',
  future: 'observation time is in the future',
  old: 'observation is older than the test maxAgeMs',
};

const cancelled = () => Object.assign(new Error('Investigation cancelled.'), { name: 'AbortError', code: 'aborted' });
const isCancel = err => err?.code === 'aborted' || err?.name === 'AbortError';
const dated = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

// coverage(problem) is optional and host-supplied. It returns a string saying what no check covers, or null.
// The string is reported as an uncertainty. It never runs or blocks a test: matches still decides that.
export function createInvestigator({ knowledge = null, workflows = [], tests = [], research = null, local = null, external = null,
  coverage = null, emit = () => {}, now = Date.now, inheritedMode = null } = {}) {
  if (knowledge && typeof knowledge.lookup !== 'function') throw new ContractError('Knowledge needs a lookup function.', 'bad_contract', 400);
  for (const fn of [research, local, external, coverage]) if (fn !== null && typeof fn !== 'function') throw new ContractError('Providers must be functions.', 'bad_contract', 400);
  if (!Array.isArray(tests) || tests.length > MAX_TESTS) throw new ContractError('Invalid test registry.', 'bad_contract', 400);
  if (!Array.isArray(workflows)) throw new ContractError('Invalid workflow registry.', 'bad_contract', 400);

  // Tests are the only things that can verify a claim. Registry entries come from code, never from model or retrieved text.
  // matches is required, so a check runs only for problems it was written for.
  // predictions say what each outcome would show about the other tests if this hypothesis held. They only set run order.
  const registry = new Map();
  for (const test of tests) {
    const id = contractId(test.id, 'test id');
    if (id.length > 90) throw new ContractError('Test id is too long.', 'bad_contract', 400); // claim ids add a prefix
    if (registry.has(id)) throw new ContractError('Duplicate test id.', 'bad_contract', 400);
    if (typeof test.run !== 'function' || typeof test.hypothesis !== 'string' || !test.hypothesis.trim()) throw new ContractError('A test needs run and hypothesis.', 'bad_contract', 400);
    if (typeof test.matches !== 'function') throw new ContractError('Every test needs a matches function.', 'bad_contract', 400);
    const maxAgeMs = test.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new ContractError('Invalid test maxAgeMs.', 'bad_contract', 400);
    const effect = test.effect ?? 'read';
    if (!['read', 'write'].includes(effect)) throw new ContractError('Invalid test effect.', 'bad_contract', 400);
    const predictions = test.predictions ?? {};
    if (typeof predictions !== 'object' || Array.isArray(predictions) || Object.values(predictions).some(value => value !== 'pass' && value !== 'fail'))
      throw new ContractError('Invalid test predictions.', 'bad_contract', 400);
    registry.set(id, { id, hypothesis: clip(test.hypothesis.trim(), 1000), run: test.run, matches: test.matches, effect, timeoutMs: test.timeoutMs, predictions, maxAgeMs });
  }
  // A deterministic workflow is a named list of test ids for one problem signature.
  const flows = workflows.map(flow => ({ id: contractId(flow.name, 'workflow name'), signature: contractId(flow.signature, 'signature'),
    steps: Array.isArray(flow.steps) ? flow.steps.map(step => contractId(step.action, 'action')) : [] }));

  async function investigate(problem, opts = {}) {
    if (typeof problem !== 'string' || !problem.trim() || problem.length > 2000) throw new ContractError('Invalid problem.', 'bad_contract', 400);
    if (containsSecret(problem)) throw new ContractError('Credentials cannot be stored in the problem.', 'secret', 422);
    const statement = problem.trim();
    // The domain keeps an audit (for example 'mcp') apart from a general question with the same words.
    const signature = problemSignature(statement, { domain: opts.domain ?? 'general' });
    // A test applies when it matches the whole problem or one of its sub-questions.
    const texts = [statement, ...decompose(statement)];
    const applies = test => texts.some(text => { try { return test.matches(text) === true; } catch { return false; } });
    const scope = validateScope(opts.scope);
    const requested = opts.mode ?? inheritedMode ?? 'auto';
    // A child investigation can only be stricter than the mode it inherited.
    const mode = inheritedMode ? narrowMode(inheritedMode, requested) : requested;
    const dataClass = opts.dataClass ?? 'internal';
    const policy = createPolicy({ mode, budget: opts.budget, externalApproved: opts.externalApproved, externalTokenBudget: opts.externalTokenBudget, dataClass, justified: opts.justified });
    const signal = opts.signal ?? new AbortController().signal;
    const executionId = opts.executionId ?? 'intel-' + randomUUID();
    const events = [];
    const event = createTelemetry({ sessionId: executionId, emit: entry => { events.push(entry); emit(entry); }, now });
    const stop = () => { if (signal.aborted) throw cancelled(); };
    // The host's coverage note is reported first. A failing host hook must not break the investigation.
    let gap = null;
    if (coverage) { try { gap = coverage(statement); } catch { gap = null; } }
    const state = { cache: new Map(), uncertainties: typeof gap === 'string' && gap.trim() ? [clip(gap.trim(), 600)] : [], strategies: [], reused: [], web: [], modelClaims: [], model: null, refusedKnowledge: 0, invalidKnowledge: 0, uses: 0 };
    const started = now();

    // Runs one registered test once per investigation. A write step runs only when approve returns exactly true.
    async function runTest(test) {
      if (state.cache.has(test.id)) return state.cache.get(test.id);
      stop();
      let entry;
      if (test.effect === 'write') {
        let approval = false;
        try { approval = typeof opts.approve === 'function' && await opts.approve({ id: test.id, effect: 'write', hypothesis: test.hypothesis }); } catch { approval = false; }
        entry = approval === true ? await execute(test) : { test, outcome: 'refused', reason: 'write step refused' };
      } else {
        entry = await execute(test);
      }
      state.cache.set(test.id, entry);
      return entry;
    }

    async function execute(test) {
      const toolUseId = test.id + '-' + (++state.uses);
      const begun = now();
      event('tool_call_start', { tool: test.id, toolUseId });
      const end = (outcome, isError) => event('tool_call_end', { tool: test.id, toolUseId, durationMs: now() - begun, isError, outcome });
      let raw = null, reason = 'failed';
      try {
        raw = await bounded(s => test.run({ problem: statement, signal: s }), { signal, timeoutMs: test.timeoutMs ?? 2000 });
      } catch (err) {
        if (signal.aborted) { end('unresolved', true); throw cancelled(); }
        reason = err?.name === 'TimeoutError' ? 'timed out' : 'failed';
      }
      if (raw?.outcome !== 'pass' && raw?.outcome !== 'fail') { end('unresolved', true); return { test, outcome: 'unresolved', reason }; }
      end(raw.outcome, false);
      // A result is verified or refuted only with a usable observation time. Otherwise it stays a hypothesis.
      // The source's time is kept when it is valid. Otherwise the run time is recorded, and the summary says so.
      const ranAt = now();
      const reported = raw.observedAt === undefined || raw.observedAt === null ? null : dated(raw.observedAt);
      const timeState = raw.observedAt === undefined || raw.observedAt === null ? 'missing'
        : reported === null ? 'invalid'
        : Date.parse(reported) > ranAt + FUTURE_SKEW_MS ? 'future'
        : ranAt - Date.parse(reported) > test.maxAgeMs ? 'old' : 'ok';
      const note = { missing: ' (source gave no observation time; recorded at run time)', invalid: ' (source gave an invalid observation time; recorded at run time)' }[timeState] ?? '';
      // independent must be stated by the test. Without it the result is only a hypothesis.
      const evidence = { id: 'e-' + test.id, kind: 'test', source: 'test:' + test.id,
        summary: clip(redact(String(raw.summary ?? raw.outcome)) + note, 1000) || raw.outcome,
        observedAt: reported ?? new Date(ranAt).toISOString(), independent: raw.independent === true };
      // A topic and value let compareEvidence find conflicts between tests.
      const observation = typeof raw.topic === 'string' && raw.topic.trim() && ['string', 'number', 'boolean'].includes(typeof raw.value)
        ? { topic: clip(raw.topic.trim(), 80), value: clip(String(raw.value), 200) } : null;
      return { test, outcome: raw.outcome, evidence, observation, timeState, fresh: timeState === 'ok' };
    }

    // Knowledge from Donut is data. Each item is checked against the caller's scope before any use.
    async function loadKnowledge() {
      let found = [];
      if (knowledge) {
        stop();
        try {
          const got = await knowledge.lookup({ problemSignature: signature, scope, signal });
          found = Array.isArray(got) ? got : [];
        } catch {
          stop();
          state.uncertainties.push('Knowledge lookup failed; this answer comes from the checks run now.');
        }
      }
      const packages = [];
      for (const item of [...found, ...(opts.priorKnowledge ?? [])]) {
        try {
          if (item?.scope !== undefined) assertScope(item.scope, scope);
          const pkg = validatePackage(item?.package ?? item, { scope });
          if (pkg.problem.signature === signature) packages.push(pkg);
        } catch (err) {
          if (err?.code === 'permission_denied') state.refusedKnowledge += 1;
          else state.invalidKnowledge += 1;
        }
      }
      return packages;
    }

    // Evidence gathered so far, in the form rankHypotheses reads. A test supports its own hypothesis when it passes.
    function evidenceSoFar() {
      return [...state.cache.values()].filter(entry => entry.evidence).map(entry => ({ id: entry.evidence.id, source: entry.evidence.source,
        independent: entry.evidence.independent, supports: entry.outcome === 'pass' ? [entry.test.id] : [], contradicts: entry.outcome === 'fail' ? [entry.test.id] : [] }));
    }

    // With predictions declared, nextTest picks the test that splits the two leading hypotheses. Otherwise registry order.
    function pickIndex(queue) {
      if (!queue.some(test => Object.keys(test.predictions).length)) return 0;
      const rows = rankHypotheses(queue.map(test => ({ id: test.id, statement: test.hypothesis })), evidenceSoFar());
      const score = new Map(rows.map(row => [row.id, row.score]));
      const choice = nextTest(queue.map(test => ({ id: test.id, score: score.get(test.id), predictions: test.predictions })));
      const index = queue.findIndex(test => test.id === choice?.test);
      return index < 0 ? 0 : index;
    }

    async function runInOrder(pending) {
      const queue = [...pending];
      while (queue.length) {
        stop();
        const [test] = queue.splice(pickIndex(queue), 1);
        await runTest(test);
      }
    }

    // Web text is retrieved data. It is sanitized and capped before it can reach any model.
    async function gatherWeb(question) {
      stop();
      let items;
      try { items = await research({ question, signal }); } catch {
        stop();
        state.uncertainties.push('Web research failed.');
        return;
      }
      state.strategies.push('web research');
      state.web = (Array.isArray(items) ? items : []).slice(0, MAX_WEB).map((item, i) => ({ id: 'web-' + (i + 1), kind: 'web',
        source: clip(String(item?.source ?? 'web'), 500), summary: clip(redact(sanitizeUntrusted(item?.text ?? '', 1000)), 1000),
        observedAt: new Date(now()).toISOString(), independent: true })).filter(item => item.summary);
    }

    function modelMessages() {
      const block = state.web.length ? '\n\n<evidence>\n' + state.web.map((item, i) => '[W' + (i + 1) + '] ' + item.summary).join('\n') + '\n</evidence>' : '';
      return [
        { role: 'system', content: 'Propose at most ' + MAX_HYPOTHESES + ' short candidate causes, one per line. No reasoning, no preamble. ' + UNTRUSTED_RULE },
        { role: 'user', content: statement + block },
      ];
    }

    // Verified means a test passed and stated independent evidence. Only tests can produce that.
    const verifiedNow = () => [...state.cache.values()].some(entry => entry.outcome === 'pass' && entry.evidence?.independent === true && entry.fresh === true);

    async function reuseKnown(packages) {
      const candidates = [
        ...packages.filter(pkg => pkg.workflow).map(pkg => ({ id: pkg.id, steps: pkg.workflow.steps.map(step => step.action) })),
        ...flows.filter(flow => flow.signature === signature).map(flow => ({ id: flow.id, steps: flow.steps })),
      ];
      for (const candidate of candidates) {
        const steps = candidate.steps.map(action => registry.get(action));
        if (!steps.length || steps.some(step => !step)) continue;
        let allVerified = true;
        for (const step of steps) {
          const entry = await runTest(step);
          if (entry.outcome !== 'pass' || entry.evidence.independent !== true || entry.fresh !== true) { allVerified = false; break; }
        }
        if (allVerified) {
          state.reused.push(candidate.id);
          state.strategies.push('reuse of a known check sequence, zero inference');
          // The known cause is back. Say what was not looked at, so a second cause is not taken as ruled out.
          const skipped = [...registry.values()].filter(test => applies(test) && !state.cache.has(test.id)).length;
          if (skipped) state.uncertainties.push('Only the known check was run. ' + skipped + ' other matching check(s) were not run, so another cause is not ruled out.');
          return true;
        }
      }
      return false;
    }

    async function solve() {
      stop();
      const packages = await loadKnowledge();
      if (await reuseKnown(packages)) return finish();

      const applicable = [...registry.values()].filter(applies);
      if (applicable.length) state.strategies.push('deterministic tests');
      await runInOrder(applicable);

      if (!verifiedNow() && research && dataClass !== 'public') state.uncertainties.push('Web research skipped: the data is not public.');
      else if (!verifiedNow() && research && mode !== 'strictly-local') await gatherWeb(statement);

      if (!verifiedNow()) {
        stop();
        const reply = await policy.infer({ messages: modelMessages(), maxTokens: MODEL_TOKENS, timeoutMs: opts.modelTimeoutMs ?? 10000 },
          { local, external, signal });
        stop();
        if (reply.ok) {
          state.model = { provider: reply.provider, model: reply.model };
          event('model_detected', { provider: reply.provider, model: reply.model, tokens: reply.tokens });
          state.strategies.push('model hypotheses, not verified');
          const lines = reply.text.split('\n').map(line => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
            .filter(line => line.length >= 8 && !containsSecret(line)).slice(0, MAX_HYPOTHESES);
          state.modelClaims = lines.map((line, i) => ({ id: 'm-' + (i + 1), text: clip(line, 240), status: 'hypothesis', confidence: CONFIDENCE.hypothesis, evidence: [] }));
        } else {
          state.uncertainties.push('Model not used: ' + reply.reason.replace(/-/g, ' ') + '.');
        }
      }
      return finish();
    }

    // Builds the package from the checks that ran, the web items and the model hypotheses.
    function finish() {
      const ranked = rankHypotheses([...state.cache.values()].map(entry => ({ id: entry.test.id, statement: entry.test.hypothesis })), evidenceSoFar());
      const entries = ranked.map(row => state.cache.get(row.id));
      const evidence = [], claims = [];
      for (const entry of entries) {
        const status = entry.evidence
          ? (entry.evidence.independent && entry.fresh ? (entry.outcome === 'pass' ? 'verified' : 'refuted') : 'hypothesis') : 'unresolved';
        if (entry.evidence) evidence.push(entry.evidence);
        claims.push({ id: 'c-' + entry.test.id, text: entry.test.hypothesis, status, confidence: CONFIDENCE[status],
          evidence: entry.evidence ? [entry.evidence.id] : [] });
      }
      const all = [...claims, ...state.modelClaims];
      // A package needs a claim. With nothing tested and no model answer, the honest claim is that the cause is open.
      if (!all.length) all.push({ id: 'c-open', text: 'The cause is not yet identified.', status: 'unresolved', confidence: CONFIDENCE.unresolved, evidence: [] });

      const count = status => claims.filter(claim => claim.status === status).length;
      const verified = count('verified'), refuted = count('refuted'), unresolved = count('unresolved');
      const decided = verified + refuted + unresolved;
      const uncertainties = [...state.uncertainties];
      for (const entry of entries) {
        if (entry.outcome === 'refused') uncertainties.push(entry.test.hypothesis + ': write step refused without approval.');
        if (entry.outcome === 'unresolved') uncertainties.push(entry.test.hypothesis + ': not tested (' + entry.reason + ').');
        if (entry.evidence && !entry.fresh) uncertainties.push(entry.test.id + ': result kept as a hypothesis (' + TIME_REASON[entry.timeState] + ').');
      }
      // Only fresh results take part in the conflict check. A stale or undated value must not create a conflict.
      const observations = entries.filter(entry => entry.observation && entry.fresh).map(entry => ({ id: entry.evidence.id, source: entry.evidence.source,
        observedAt: entry.evidence.observedAt, ...entry.observation }));
      for (const conflict of compareEvidence(observations, { now: now() }).conflicts) uncertainties.push('Conflicting evidence on ' + conflict.topic + ': ' + conflict.values.join(' vs ') + '.');
      if (state.refusedKnowledge) uncertainties.push(state.refusedKnowledge + ' knowledge item(s) from another organization or project were refused.');
      if (state.invalidKnowledge) uncertainties.push(state.invalidKnowledge + ' stored knowledge item(s) failed validation and were ignored.');
      if (state.modelClaims.length) uncertainties.push('Model hypotheses are not verified.');
      if (!verified) uncertainties.push('No hypothesis was verified.');

      const summary = [];
      if (state.reused.length) summary.push('Reused ' + state.reused.join(', ') + '.');
      summary.push('Deterministic checks: ' + verified + ' verified, ' + refuted + ' refuted, ' + unresolved + ' unresolved.');
      if (state.modelClaims.length) summary.push(state.modelClaims.length + ' model hypotheses kept unverified.');
      const steps = entries.filter(entry => entry.outcome === 'pass' && entry.evidence?.independent && entry.fresh)
        .map(entry => ({ action: entry.test.id, detail: entry.test.hypothesis, expect: 'pass' })).slice(0, 32);

      const draft = {
        version: CONTRACT_VERSION, kind: 'intelligence', id: 'pkg-' + randomUUID(), createdAt: new Date(now()).toISOString(),
        producer: { agent: 'jose', executionId, mode, provider: state.model?.provider, model: state.model?.model },
        scope, classification: dataClass, problem: { statement, signature },
        evidence: [...evidence, ...state.web], claims: all, reasoningSummary: summary.join(' ').slice(0, 1200),
        causes: [], decisionCriteria: [], strategies: [...new Set(state.strategies)].slice(0, 20),
        diagnostics: [], failureConditions: steps.length ? ['A verified check fails when run again.'] : [],
        verification: entries.map(entry => entry.test.id + ': ' + entry.outcome).slice(0, 20),
        applicability: { appliesWhen: ['Problem signature ' + signature], notWhen: [] },
        confidence: decided ? verified / decided : 0,
        workflow: steps.length ? { name: signature, steps } : null,
        uncertainties: uncertainties.slice(0, 20).map(line => clip(line, 600)),
      };
      return { package: validatePackage(draft, { scope }), usage: policy.usage(), reused: state.reused, events };
    }

    event('agent_spawn', { name: 'investigation', agent: 'jose', mode });
    let outcome = 'failed';
    try {
      const result = await solve();
      outcome = result.package.claims.some(claim => claim.status === 'verified') ? 'verified' : 'unresolved';
      return result;
    } catch (err) {
      outcome = isCancel(err) ? 'cancelled' : 'failed';
      throw err;
    } finally {
      event('agent_complete', { name: 'investigation', agent: 'jose', outcome, durationMs: now() - started });
    }
  }

  return { investigate };
}
