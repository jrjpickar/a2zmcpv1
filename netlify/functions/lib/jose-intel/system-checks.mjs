// Read-only evidence about the connected systems, taken from Jose's own diagnostics. Each check answers "is this system failing?".
// Only checks that really contacted a system count. A key that is merely present, or a feed that is not set up, proves nothing.
// A question about systems in general. "The Slack integration" names one system, so it is not general.
const GENERAL = /\b(?:systems|everything|diagnostics|(?:all|any|every|which|what)(?: of)?(?: the| our)? (?:systems?|integrations?|feeds?|data sources?))\b/i;
const NAMES = { estimating: ['desk'], ghl: ['gohighlevel', 'high level', 'won sales'] };
const words = check => {
  const name = check.id.slice(check.id.indexOf(':') + 1).toLowerCase();
  return [name.replace(/[^a-z0-9]+/g, ' '), String(check.label || '').toLowerCase().replace(/\(.*?\)|production deploy/g, '').trim(), ...(NAMES[name] || [])]
    .filter(word => word.length > 2);
};
const probed = check => /^(?:source|deploy):[A-Za-z0-9_.-]{1,60}$/.test(check?.id || '') && Boolean(check.checkedAt);
const WORKING = { ok: true, error: false, stale: false };

// status in, { working } out. working is null when the diagnostics cannot tell.
export const reading = check => ({ working: probed(check) && Object.hasOwn(WORKING, check.status) ? WORKING[check.status] : null,
  summary: (check?.label || check?.id || 'Unknown system') + ': ' + (check?.status || 'no reading') + (check?.detail ? ' (' + check.detail + ')' : ''), observedAt: check?.checkedAt });

const named = (check, problem) => {
  const text = ' ' + problem.toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
  return words(check).some(word => text.includes(' ' + word + ' '));
};
// Says what was not looked at, so silence about a system is never read as "fine".
export const systemCoverage = checks => problem => {
  const known = checks.filter(probed), hit = GENERAL.test(problem) ? known : known.filter(check => named(check, problem));
  const list = items => items.map(check => check.label).join(', ') || 'none';
  return hit.length ? 'Checked only: ' + list(hit) + '. No other system was checked.'
    : 'No check covers this problem. Jose can check: ' + list(known) + '.';
};

export function systemTests(checks) {
  return checks.filter(probed).slice(0, 35).map(check => ({
    id: check.id, hypothesis: check.label + ' is not working', effect: 'read',
    matches: problem => GENERAL.test(problem) || named(check, problem),
    async run() {
      const { working, summary, observedAt } = reading(check);
      // No answer is unresolved. It is never read as working or as failing.
      return working === null ? null : { outcome: working ? 'fail' : 'pass', summary, observedAt, independent: true };
    },
  }));
}

// For the auditor: subject.ref names the check, and the collector reads it itself.
export const systemCollector = read => async ({ subject, signal }) => {
  const check = (await read({ signal })).find(item => item.id === subject.ref);
  const { working, summary, observedAt } = reading(check);
  return working === null ? { value: null, observedAt } : { value: { working }, summary, observedAt, source: 'diagnostics:' + subject.ref };
};
export const isWorking = value => (value.working === true ? { verdict: 'pass', reason: 'The system answered.' }
  : value.working === false ? { verdict: 'fail', reason: 'The system is failing or its data is stale.' } : { verdict: 'blocked', reason: 'no reading' });
