// Deterministic checks for the auditor. No model, no network, no storage.
// A check takes the observed value and returns { verdict, reason, findings }.
// verdict is pass, fail or blocked. Missing or stale data is blocked, never zero and never a pass.
import { containsSecret } from '../intel/safety.mjs';
import { canVerify, validateFinding } from './contracts.mjs';

const MINUTE = 60_000;
// Used only when the auditor does not pass the audit target.
const DEFAULT_TARGET = { totals: 'data', workflow: 'workflow', implementation: 'implementation', security: 'security' };
const isNum = v => typeof v === 'number' && Number.isFinite(v);

// Stale data is blocked. A timestamp in the future means a broken clock or source, so it is blocked too.
function freshness(observedAt, now, maxAgeMs) {
  const at = Date.parse(observedAt);
  if (!Number.isFinite(at)) return 'missing time';
  const age = now - at;
  if (age < -MINUTE) return 'time is in the future';
  if (age > maxAgeMs) return 'stale data';
  return null;
}

// Wraps one problem as a finding. Independent evidence makes it confirmed, which then needs steps, a remedy and acceptance.
// Without it the problem is only suspected and carries no proof requirements.
export function makeFinding(ctx, check, n, { severity = 'medium', title, detail, reproduce, remediation, acceptance }) {
  const evidence = ctx.evidence || [];
  const confirmed = evidence.some(canVerify);
  return validateFinding({
    id: (ctx.criterion?.id || 'check') + '.' + check + '.' + n,
    target: ctx.target || DEFAULT_TARGET[check] || 'infrastructure',
    severity,
    status: confirmed ? 'confirmed' : 'suspected',
    title, detail, evidence,
    reproduce: reproduce || [`Run the ${check} check on the same subject.`],
    remediation: remediation || ['Fix the reported condition.'],
    acceptance: acceptance || [`The ${check} check passes on a fresh independent run.`],
  });
}

// Shared result shape: any problem fails, else any missing input blocks, else pass.
function result(problems, blocks, findings, extra = {}) {
  const verdict = problems.length ? 'fail' : blocks.length ? 'blocked' : 'pass';
  const reason = problems[0] || blocks[0] || 'ok';
  return { verdict, reason, findings, ...extra };
}

// Totals or counts from two systems must agree within tolerance.
// value: { left: { label, value, observedAt }, right: { label, value, observedAt } }; options: { tolerance, maxAgeMs, severity }
export function compareTotals(value, ctx = {}) {
  const { options = {}, now = Date.now() } = ctx;
  const { left, right } = value || {};
  const maxAgeMs = options.maxAgeMs ?? 15 * MINUTE, tolerance = options.tolerance ?? 0;
  const blocks = [];
  for (const side of [left, right]) {
    if (!side || !isNum(side.value)) blocks.push('missing ' + (side?.label || 'total'));
    else if (freshness(side.observedAt, now, maxAgeMs)) blocks.push(freshness(side.observedAt, now, maxAgeMs) + ' for ' + side.label);
  }
  if (blocks.length) return result([], blocks, []);
  const diff = Math.abs(left.value - right.value);
  if (diff <= tolerance) return result([], [], [], { difference: diff });
  const detail = left.label + ' is ' + left.value + ' and ' + right.label + ' is ' + right.value + ' (difference ' + diff + ', tolerance ' + tolerance + ').';
  const finding = makeFinding(ctx, 'totals', 1, {
    severity: options.severity || 'high', title: 'Totals differ between ' + left.label + ' and ' + right.label, detail,
    reproduce: ['Read ' + left.label + ' and ' + right.label + ' for the same period.', 'Compare the two totals.'],
    remediation: ['Find the records that differ and correct the source of the gap.'],
    acceptance: ['The two totals agree within ' + tolerance + ' on a fresh read.'],
  });
  return result([detail], [], [finding], { difference: diff });
}

// Latency and error thresholds from samples. Too few samples is blocked.
// value: { observedAt, samples: [{ ms, ok }] }; options: { minSamples, p50Max, p95Max, errorRateMax, maxAgeMs }
export function checkLatency(value, ctx = {}) {
  const { options = {}, now = Date.now() } = ctx;
  const minSamples = options.minSamples ?? 20, samples = Array.isArray(value?.samples) ? value.samples : [];
  const blocks = [];
  if (!Array.isArray(value?.samples)) blocks.push('no samples');
  else if (samples.some(s => !isNum(s?.ms) || s.ms < 0 || typeof s.ok !== 'boolean')) blocks.push('invalid sample');
  else if (samples.length < minSamples) blocks.push('too few samples (' + samples.length + ' of ' + minSamples + ')');
  const stale = freshness(value?.observedAt, now, options.maxAgeMs ?? 15 * MINUTE);
  if (stale) blocks.push(stale);
  if (blocks.length) return result([], blocks, []);
  const sorted = samples.map(s => s.ms).sort((a, b) => a - b);
  // Nearest-rank percentile: the value at ceil(p * n), so a small sample never reports a value it did not see.
  const pct = p => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  const metrics = { count: samples.length, p50: pct(0.5), p95: pct(0.95), errorRate: samples.filter(s => !s.ok).length / samples.length };
  const problems = [], findings = [];
  const limits = [['p50', options.p50Max, metrics.p50], ['p95', options.p95Max, metrics.p95], ['error rate', options.errorRateMax, metrics.errorRate]];
  for (const [name, max, got] of limits) {
    if (max === undefined || got <= max) continue;
    const text = name + ' is ' + got + ', above the limit ' + max;
    problems.push(text);
    findings.push(makeFinding(ctx, name.replace(' ', ''), problems.length, {
      severity: options.severity || 'medium', title: 'Health threshold exceeded: ' + name, detail: text + ' over ' + metrics.count + ' samples.',
      reproduce: ['Collect at least ' + minSamples + ' samples from the same endpoint.', 'Compute ' + name + ' from the samples.'],
      remediation: ['Find the slow or failing path and fix it.'], acceptance: [name + ' stays at or under ' + max + ' on a fresh sample run.'],
    }));
  }
  return result(problems, [], findings, { metrics });
}

// A workflow suggestion must be safe to hand to Donut. Missing expected results, unknown or unapproved writes,
// secrets and unbounded loops all fail. An empty workflow fails too.
// value: { name, steps: [{ action, detail, expect, repeat? }] }; options: { allowedActions: { name: 'read'|'write' }, approvedWrites: [], maxSteps, maxRepeat }
export function reviewWorkflow(value, ctx = {}) {
  const { options = {} } = ctx;
  const allowed = options.allowedActions;
  if (!allowed || typeof allowed !== 'object') return result([], ['no action allowlist'], []);
  const steps = Array.isArray(value?.steps) ? value.steps : null;
  if (!steps) return result([], ['no steps'], []);
  const problems = [];
  const add = (severity, title, detail) => { problems.push(detail); findings.push(makeFinding(ctx, 'workflow', findings.length + 1, { severity, title, detail, remediation: ['Change the workflow so this step is allowed and bounded.'], acceptance: ['The workflow review passes with the same allowlist.'] })); };
  const findings = [];
  if (!steps.length) add('medium', 'Workflow has no steps', 'The workflow has no steps.');
  if (steps.length > (options.maxSteps ?? 32)) add('medium', 'Workflow is too long', 'The workflow has ' + steps.length + ' steps, above the limit.');
  const approved = new Set(options.approvedWrites || []), maxRepeat = options.maxRepeat ?? 10;
  steps.forEach((step, i) => {
    const n = 'Step ' + (i + 1);
    if (!step || typeof step.expect !== 'string' || !step.expect.trim()) add('medium', 'Step has no expected result', n + ' has no expected result.');
    if (!step || !Object.prototype.hasOwnProperty.call(allowed, step.action)) add('high', 'Unknown action', n + ' uses an action that is not on the allowlist.');
    else if (allowed[step.action] === 'write' && !approved.has(step.action)) add('high', 'Unapproved write', n + ' writes through ' + step.action + ' without approval.');
    if (step?.repeat !== undefined && (!Number.isInteger(step.repeat) || step.repeat < 1 || step.repeat > maxRepeat)) add('high', 'Unbounded loop', n + ' repeats without a bound of ' + maxRepeat + '.');
    if (/\b(?:forever|indefinitely|infinite|until stopped|keep trying)\b/i.test(String(step?.detail || ''))) add('high', 'Unbounded loop', n + ' describes a loop with no end.');
  });
  // The text is checked as a whole. A secret value is never copied into a finding.
  if (containsSecret(JSON.stringify(steps))) add('critical', 'Secret in workflow', 'A credential-shaped value appears in the workflow steps.');
  return result(problems, [], findings);
}

// Test run and changed files against what the change may touch.
// value: { run: { exitCode, total, passed, failed, skipped }, changedFiles: [], claimedPassing: boolean, observedAt }
// options: { owned: [path prefixes], maxAgeMs }
export function reviewImplementation(value, ctx = {}) {
  const { options = {}, now = Date.now() } = ctx;
  const run = value?.run, blocks = [], problems = [], findings = [];
  const add = (severity, title, detail) => { problems.push(detail); findings.push(makeFinding(ctx, 'implementation', findings.length + 1, { severity, title, detail, remediation: ['Fix the change until the tests pass and only owned files change.'], acceptance: ['The implementation review passes on a fresh run.'] })); };
  const stale = freshness(value?.observedAt, now, options.maxAgeMs ?? 15 * MINUTE);
  if (stale) blocks.push(stale);
  if (!run) {
    // A pass claim with no recorded run is a defect. No claim and no run is only missing data.
    if (value?.claimedPassing) add('high', 'Claimed passing with no recorded run', 'The change claims passing tests, but no test run was recorded.');
    else blocks.push('no test run recorded');
  } else {
    if (!isNum(run.exitCode)) blocks.push('no exit code');
    else if (run.exitCode !== 0) add('high', 'Test run failed', 'The test run exited with code ' + run.exitCode + '.');
    const counts = [run.total, run.passed, run.failed, run.skipped];
    if (!counts.every(c => Number.isInteger(c) && c >= 0)) blocks.push('missing test counts');
    else if (run.passed + run.failed + run.skipped !== run.total) blocks.push('test counts do not add up');
    else {
      if (run.failed > 0) add('high', 'Failing tests', run.failed + ' test(s) failed.');
      if (run.skipped > 0) add('medium', 'Skipped tests', run.skipped + ' test(s) were skipped.');
    }
    if (value?.claimedPassing && (run.exitCode !== 0 || run.failed > 0)) add('high', 'Claimed passing but the run failed', 'The change claims passing tests, but the recorded run failed.');
  }
  if (!Array.isArray(options.owned) || !options.owned.length) blocks.push('no ownership list');
  else if (!Array.isArray(value?.changedFiles)) blocks.push('no changed files list');
  else {
    const outside = value.changedFiles.filter(file => typeof file !== 'string' || !options.owned.some(prefix => file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')));
    if (outside.length) add('high', 'Changed files outside ownership', 'Changed outside the declared ownership: ' + outside.slice(0, 10).map(String).join(', ') + '.');
  }
  return result(problems, blocks, findings);
}

// Open endpoints, secrets in text and cross-organization access.
// value: { endpoints: [{ path, auth }], texts: [string], access: [{ actorOrg, resourceOrg, resource }] }
// options: { publicPaths: [] } for endpoints that are meant to be open
export function reviewSecurity(value, ctx = {}) {
  const { options = {} } = ctx;
  const problems = [], blocks = [], findings = [];
  const add = (severity, title, detail, remediation) => { problems.push(detail); findings.push(makeFinding(ctx, 'security', findings.length + 1, { severity, title, detail, remediation: [remediation], acceptance: ['The security review passes on a fresh run.'] })); };
  if (!Array.isArray(value?.endpoints) || !Array.isArray(value?.texts) || !Array.isArray(value?.access)) return result([], ['incomplete security facts'], []);
  for (const endpoint of value.endpoints) {
    if (typeof endpoint?.auth !== 'boolean') blocks.push('unknown auth for ' + String(endpoint?.path).slice(0, 80));
    else if (endpoint.auth === false && !(options.publicPaths || []).includes(endpoint.path)) add('high', 'Open endpoint', 'The endpoint ' + String(endpoint.path).slice(0, 120) + ' has no authentication and is not meant to be public.', 'Require authentication on this endpoint or list it as public.');
  }
  // Only the presence of a secret is reported. Its value stays out of the finding.
  value.texts.forEach((text, i) => { if (containsSecret(text)) add('critical', 'Secret in text', 'Text ' + (i + 1) + ' contains a credential-shaped value. The value is not repeated here.', 'Remove the credential and rotate it.'); });
  for (const item of value.access) {
    if (!item?.actorOrg || !item?.resourceOrg) blocks.push('missing organization for access');
    else if (item.actorOrg !== item.resourceOrg) add('critical', 'Cross-organization access', 'An actor from another organization reached ' + String(item.resource).slice(0, 120) + '.', 'Enforce the organization check on this path.');
  }
  return result(problems, blocks, findings);
}

export const CHECKS = Object.freeze({ compareTotals, checkLatency, reviewWorkflow, reviewImplementation, reviewSecurity });
