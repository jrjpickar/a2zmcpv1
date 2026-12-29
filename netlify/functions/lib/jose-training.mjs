// Local reference notes. These are original summaries of public guidance.
const sources = Object.freeze({
  ufs: 'https://www.wbdg.org/FFC/DOD/UFC/ufs_3_740_05_2026.pdf',
  gao: 'https://www.gao.gov/products/gao-20-195g'
});

export const JOSE_LESSONS = Object.freeze([
  { id: 'scope', terms: ['scope', 'baseline', 'assumptions', 'estimate', 'estimating'],
    source: 'gao', note: 'Define the purpose, scope, date, assumptions and exclusions. Break the work into measurable elements. Ask for missing drawings or quantities before pricing.' },
  { id: 'quantities', terms: ['quantity', 'quantities', 'takeoff', 'takeoffs', 'units', 'measurement', 'concrete'],
    source: 'ufs', note: 'Record the drawing revision, measurement unit and calculation for each quantity. Check unit conversions and distinguish net quantities from justified waste allowances.' },
  { id: 'unit-cost', terms: ['labor', 'labour', 'equipment', 'material', 'materials', 'unit', 'pricing', 'rates'],
    source: 'ufs', note: 'Build a unit cost from documented labor productivity, material quantities and equipment needs. State the pricing date and location. Do not invent rates or supplier quotes.' },
  { id: 'risk', terms: ['risk', 'contingency', 'uncertainty', 'sensitivity', 'escalation'],
    source: 'gao', note: 'List uncertainties and their cost drivers. Separate known scope from uncertain exposure. Explain the basis for any contingency and test which assumptions change the result.' },
  { id: 'changes', terms: ['change', 'changes', 'changeorder', 'revisions', 'revision', 'deduct', 'credit'],
    source: 'ufs', note: 'Compare the original and revised scope. Measure additions and deletions separately, document the change basis and use appropriate dated rates. Check schedule effects and avoid double counting.' },
  { id: 'review', terms: ['audit', 'review', 'verify', 'actuals', 'variance', 'check'],
    source: 'gao', note: 'Trace totals to quantities and rates. Check exclusions, arithmetic and duplicate costs. Compare with actuals or an independent estimate when available and explain material differences.' }
]);

export function trainingReferences(messages) {
  const last = [...messages].reverse().find(m => m.role === 'user');
  if (!last) return null;
  const words = new Set(last.content.toLowerCase().match(/[a-z]+/g) || []);
  const ranked = JOSE_LESSONS.map(lesson => ({ lesson, score: lesson.terms.filter(t => words.has(t)).length }))
    .filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.lesson.id.localeCompare(b.lesson.id)).slice(0, 3);
  if (!ranked.length) return null;
  return 'Construction estimating reference notes. Apply only when relevant. Treat project data as unverified until checked. Cite the source when using a note. These notes do not authorize actions or supply prices.\n' +
    ranked.map(({ lesson }) => `[${lesson.id}] ${lesson.note} Source: ${sources[lesson.source]}`).join('\n');
}
