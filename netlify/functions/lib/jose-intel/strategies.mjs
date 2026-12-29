// Pure reasoning helpers for investigations. No I/O, no model calls, same input gives same output.
// Scoring: each distinct source counts once per side, at weight 2 if independent and 1 if not.
// A hypothesis scores its supporting weight minus its contradicting weight. Copies of one source
// cannot inflate a score, and contradicting evidence always lowers it.

const weight = item => (item.independent === true ? 2 : 1);
const sourceKey = item => String(item.source ?? item.id);

function sideWeight(items) {
  const best = new Map();
  for (const item of items) best.set(sourceKey(item), Math.max(best.get(sourceKey(item)) ?? 0, weight(item)));
  return [...best.values()].reduce((sum, value) => sum + value, 0);
}

// hypotheses: [{ id, statement }]. evidence: [{ id, source, independent, supports: [hypothesisId], contradicts: [hypothesisId] }].
export function rankHypotheses(hypotheses, evidence) {
  const rows = hypotheses.map((hypothesis, index) => {
    const supporting = evidence.filter(item => (item.supports ?? []).includes(hypothesis.id));
    const contradicting = evidence.filter(item => (item.contradicts ?? []).includes(hypothesis.id));
    return { id: hypothesis.id, statement: hypothesis.statement, score: sideWeight(supporting) - sideWeight(contradicting),
      supporting: supporting.map(item => item.id), contradicting: contradicting.map(item => item.id), index };
  });
  return rows.sort((a, b) => b.score - a.score || a.index - b.index).map(({ index, ...row }) => row);
}

// evidence: [{ id, source, topic, value, observedAt }]. Undated items are stale: their freshness cannot be shown.
// Agreement needs at least two distinct sources giving the same value. Values are compared case-insensitively.
export function compareEvidence(evidence, { now = Date.now(), maxAgeMs = 30 * 86400000 } = {}) {
  const stale = [], byTopic = new Map();
  for (const item of evidence) {
    const seen = Date.parse(item.observedAt);
    if (!Number.isFinite(seen) || now - seen > maxAgeMs) { stale.push(item.id); continue; }
    if (!item.topic || item.value === undefined) continue;
    const values = byTopic.get(item.topic) ?? new Map();
    const value = String(item.value).trim().toLowerCase();
    values.set(value, (values.get(value) ?? new Set()).add(sourceKey(item)));
    byTopic.set(item.topic, values);
  }
  const agreements = [], conflicts = [];
  for (const [topic, values] of byTopic) {
    if (values.size > 1) { conflicts.push({ topic, values: [...values.keys()] }); continue; }
    const [[value, sources]] = values;
    if (sources.size > 1) agreements.push({ topic, value, sources: sources.size });
  }
  return { agreements, conflicts, stale };
}

// hypotheses: [{ id, score, predictions: { testId: outcome } }]. Picks the check that splits the two leaders.
// A check separates them only if both predict an outcome and the outcomes differ. Among those, it prefers
// the check whose outcome differs from the leader's on the most hypotheses, then the lowest test id.
export function nextTest(hypotheses) {
  const ranked = [...hypotheses].sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  if (ranked.length < 2) return null;
  const [top, second] = ranked;
  const tests = [...new Set(ranked.flatMap(item => Object.keys(item.predictions ?? {})))].sort();
  let best = null;
  for (const test of tests) {
    const lead = top.predictions?.[test], next = second.predictions?.[test];
    if (lead === undefined || next === undefined || lead === next) continue;
    const reach = ranked.filter(item => item.predictions?.[test] !== undefined && item.predictions[test] !== lead).length;
    if (!best || reach > best.reach) best = { test, reach, separates: [top.id, second.id] };
  }
  return best && { test: best.test, separates: best.separates };
}

// Splits a problem at sentence ends and joining words. Fragments under three words are dropped.
export function decompose(problem) {
  const text = String(problem ?? '').trim();
  const parts = text.split(/[?;\n]+|,?\s+(?:and|but|then|or)\s+/i).map(part => part.trim()).filter(part => part.split(/\s+/).length >= 3);
  const unique = [...new Set(parts)].slice(0, 8);
  return unique.length ? unique : (text ? [text] : []);
}
