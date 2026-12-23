// Repeat questions become saved routines. When the same person asks Jose an equivalent question a second time, a model plans a small
// program once. From then on the question is answered by running the program: fresh data, no model call.
//
// A program is data, never code: an ordered list of read-only tools with typed arguments, and a text template. It is checked when it is
// built and again on every run. Only the tools in CATALOG can appear, and only while the person's current sign-in may use them, so a
// routine never shows more than the person could read themselves. It never writes, sends or changes anything.
//
// Kept per person: a hash of questions asked once, and for routines the question, the program and run counts. Never an answer.
// Periods stay relative: "this month" is worked out on every run. Anything unclear, or any failure, goes the normal way.
import { createHash } from 'node:crypto';
import { groqJson } from './email-compose.mjs';
import { update } from './jarvis-memory.mjs';
import { validateArguments } from './mcp-runtime.mjs';

const MAX_ROUTINES = 30, MAX_SEEN = 60, SEEN_MS = 60 * 86400000, MAX_STEPS = 3, ROWS = 10, MAX_FAILS = 3;
export const BUILD_MS = 12000;
export const CATALOG = new Set(['a2z_operating_report', 'metric_history', 'a2z_mail_command_center',
  'email_get_metrics', 'email_get_unanswered', 'email_get_opportunities', 'email_get_deadlines', 'email_get_followups', 'email_get_payment_commitments', 'email_get_risks', 'email_get_briefing', 'email_get_volume', 'email_get_commitments', 'email_get_alerts',
  'core_jobs_search', 'core_revenue_summary', 'core_calls_summary', 'core_bids_list', 'core_sync_health',
  'ops_dispatch_jobs', 'ops_estimating_pipeline', 'ops_won_jobs', 'ops_change_orders', 'ops_users', 'ops_conversations', 'ops_conversation_lines', 'ops_slack_feed', 'ops_tasks_list']);

const sha = value => createHash('sha256').update(value).digest('hex');
export const routinesKey = userId => 'jose/routines/' + sha(String(userId)).slice(0, 40);
const empty = () => ({ version: 1, next: 1, seen: {}, routines: [] });

// ---------- the question ----------
const PERIODS = [
  ['last_7_days', /\b(?:last|past) (?:7|seven) days\b/], ['last_30_days', /\b(?:last|past) (?:30|thirty) days\b/], ['next_7_days', /\bnext (?:7|seven) days\b/],
  ['this_week', /\b(?:this week|week to date|so far this week)\b/], ['last_week', /\blast week\b/], ['next_week', /\bnext week\b/],
  ['this_month', /\b(?:this month|month to date|so far this month)\b/], ['last_month', /\blast month\b/],
  ['this_year', /\b(?:this year|year to date|so far this year)\b/], ['last_year', /\blast year\b/],
  ['yesterday', /\byesterday\b/], ['tomorrow', /\btomorrow\b/], ['today', /\b(?:today|right now|so far today)\b/],
];
// Words that need judgement, point at something said before, name a fixed date, or ask for a change. Those always go the normal way.
const NOT_A_ROUTINE = /\b(?:why|should|explain|think|advice|advise|suggest|recommend|compare|versus|vs|better|worse|best|worst|it|its|that|those|these|them|he|she|they|same|previous|again|instead|quarter|q[1-4]|days?|weeks?|months?|years?|hours?|since|until|ago|january|february|march|april|may|june|july|august|september|october|november|december|mon|tues|wednes|thurs|fri|satur|sun)(?:day)?\b|\d/;
const POLITE = /^ (?:hey|hi|hello|ok|okay|so|now|please|jose|(?:can|could|would|will) you|i (?:want|need) to (?:know|see)|let me (?:know|see)|(?:tell|show|give) me|pull up|check|look up|what is|what are|whats|what) /;
const FILLER = new Set('a an the please jose is are was were been be did do does have has had currently now there thanks thank'.split(' '));
const SAME = { won: 'win', wins: 'win', emails: 'email', texts: 'text', me: 'i', my: 'i', mine: 'i', us: 'we', our: 'we', ours: 'we' };

// text -> { shape, period } or null when the wording is not clear enough to be the same question twice.
// Word order, "my" against "our", "all" and small words like "to" all stay in the shape: "who owes us" is not "who do we owe".
// The period is part of it too, so a program planned for a month is never reused for a day.
export function questionShape(text) {
  let t = ' ' + String(text || '').slice(0, 400).toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/'s\b/g, '').replace(/'/g, '').replace(/[^\p{L}\d]+/gu, ' ').trim() + ' ';
  if (t.length < 8 || t.length > 200) return null;
  const found = [];
  for (const [name, pattern] of PERIODS) if (pattern.test(t)) { found.push(name); t = t.replace(pattern, ' '); if (pattern.test(t)) return null; }
  if (found.length > 1) return null;
  while (POLITE.test(t)) t = t.replace(POLITE, ' ');
  t = t.replace(/\bhow (?:many|much)\b|\bnumber of\b|\bcount of\b/g, ' #count ');
  if (NOT_A_ROUTINE.test(t)) return null;
  const words = t.split(/\s+/).filter(word => word && !FILLER.has(word)).map(word => SAME[word] || (word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word));
  if (words.filter(word => word !== '#count').length < 1) return null;
  return { shape: words.join(' ') + (found[0] ? ' <' + found[0] + '>' : ''), period: found[0] || null };
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
const shift = (day, days) => new Date(Date.parse(day + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
// Pacific days. from and to are the period up to today; end is the last day of the whole period (Friday's deadline is still "this week").
export function periodDates(name, now = Date.now()) {
  const today = dayFormat.format(now), weekday = (new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7, monday = shift(today, -weekday);
  const monthStart = today.slice(0, 8) + '01', lastMonthEnd = shift(monthStart, -1), nextMonth = shift(monthStart, 32).slice(0, 8) + '01', year = Number(today.slice(0, 4));
  const range = { today: [today, today], yesterday: [shift(today, -1), shift(today, -1)], tomorrow: [shift(today, 1), shift(today, 1)],
    last_7_days: [shift(today, -6), today], last_30_days: [shift(today, -29), today], next_7_days: [today, shift(today, 6)],
    this_week: [monday, today, shift(monday, 6)], last_week: [shift(monday, -7), shift(monday, -1)], next_week: [shift(monday, 7), shift(monday, 13)],
    this_month: [monthStart, today, shift(nextMonth, -1)], last_month: [lastMonthEnd.slice(0, 8) + '01', lastMonthEnd],
    this_year: [year + '-01-01', today, year + '-12-31'], last_year: [year - 1 + '-01-01', year - 1 + '-12-31'] }[name];
  if (!range) return null;
  const [from, to, end = to] = range;
  return { from, to, end, date: from === end ? from : null, month: name.endsWith('_month') ? from.slice(0, 7) : null };
}

// ---------- the program ----------
const PATH = /^[a-c](?:\.(?:[A-Za-z_]\w{0,60}|\d{1,2})){1,8}$/, FIELD = /^[A-Za-z_]\w{0,60}(?:\.[A-Za-z_]\w{0,60}){0,4}$/;
const FORMATS = ['text', 'number', 'money', 'date', 'count'];
const DATED = /^(?:from|to|date|dateFrom|dateTo|fromMonth|toMonth|dueFrom|dueTo|days|preset|start|end)$/;
const TOKEN = /\{\{([^{}]*)\}\}/g, EACH = /\{\{#each ([\w.]+)\}\}([\s\S]*?)\{\{\/each\}\}/g;
const bad = message => { throw new RangeError('Routine: ' + message); };

function checkToken(token, path) {
  const [name, format = 'text', ...rest] = token.trim().split('|').map(part => part.trim());
  if (rest.length || !path.test(name) || !FORMATS.includes(format)) bad('bad value ' + token.slice(0, 60));
}

// Throws unless every part is allowed. usable: name -> action, only what this person may run now.
export function checkProgram(program, { usable, question, period }) {
  if (!program || program.version !== 1 || !Array.isArray(program.steps) || !program.steps.length || program.steps.length > MAX_STEPS) bad('bad steps');
  const words = String(question).toLowerCase();
  let bound = 0;
  program.steps.forEach((step, index) => {
    if (step?.id !== 'abc'[index] || Object.keys(step).some(name => !['id', 'action', 'args'].includes(name))) bad('bad step');
    const entry = usable.get(step.action);
    if (!entry) bad('tool not available');
    if (!step.args || typeof step.args !== 'object' || Array.isArray(step.args)) bad('bad arguments');
    const properties = entry.inputSchema?.properties || {};
    let here = 0;
    for (const [name, value] of Object.entries(step.args)) {
      const rule = Object.hasOwn(properties, name) ? properties[name] : bad('unknown argument');
      if (value && typeof value === 'object') {
        if (Object.keys(value).join() !== 'period' || !['from', 'to', 'end', 'date', 'month'].includes(value.period) || !period) bad('bad period');
        here++;
      } else if (typeof value === 'string') {
        // A fixed date would go stale, and a name the person never said would be made up.
        if (/\d{4}-\d{2}/.test(value) || !(rule.enum?.includes(value) || ['me', 'unassigned'].includes(value) || (value.length > 1 && words.includes(value.toLowerCase())))) bad('argument not from the question');
        if (period && DATED.test(name)) bad('fixed period');
      } else if (typeof value === 'number' ? (period && DATED.test(name)) || !Number.isInteger(value) : typeof value !== 'boolean') bad('bad argument');
    }
    if (period && !here && Object.keys(properties).some(name => DATED.test(name))) bad('period not used');
    bound += here;
  });
  if (period && !bound) bad('period not used');
  return program;
}

// capped: steps whose tool returns at most so many rows. Their length is not a total, so it cannot be counted.
export function checkTemplate(template, steps, capped = new Set()) {
  if (typeof template !== 'string' || !template.trim() || template.length > 1500) bad('bad template');
  const roots = new Set(steps.map(step => step.id));
  let values = 0;
  const rest = template.replace(EACH, (_all, path, body) => {
    if (!PATH.test(path) || !roots.has(path[0])) bad('bad list');
    if (!TOKEN.test(body)) bad('empty list');
    TOKEN.lastIndex = 0;
    values++;
    return body.replace(TOKEN, (_token, inner) => { checkToken(inner, FIELD); return ''; });
  }).replace(TOKEN, (_all, inner) => { checkToken(inner, PATH); if (!roots.has(inner.trim()[0])) bad('unknown step'); if (capped.has(inner.trim()[0]) && /\|\s*count\s*$/.test(inner)) bad('count of a capped list'); values++; return ''; });
  // Every figure must come from the data. A number typed into the template would be wrong from the next day on.
  if (/[{}]/.test(rest) || /\d/.test(rest.replace(/\bA2Z\b/gi, ''))) bad('fixed figure in template');
  if (!values) bad('template shows no data');
  return template;
}

const read = (value, path) => path.split('.').reduce((at, name) => (at !== null && typeof at === 'object' && Object.hasOwn(at, name) ? at[name] : undefined), value);
function format(value, kind) {
  if (value === undefined) bad('the data changed shape');
  if (value === null || value === '') return 'not available';
  if (kind === 'count') return Array.isArray(value) ? String(value.length) : bad('not a list');
  if (typeof value === 'object') bad('not a single value');
  if (kind === 'money' || kind === 'number') {
    const number = typeof value === 'number' ? value : /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
    if (!Number.isFinite(number)) return 'not available';
    return number.toLocaleString('en-US', kind === 'money' ? { style: 'currency', currency: 'USD', maximumFractionDigits: 0 } : { maximumFractionDigits: 1 });
  }
  if (kind === 'date') { const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : Number.isFinite(Date.parse(value)) ? dayFormat.format(Date.parse(value)) : null; return at || 'not available'; }
  return String(value).replace(/\s+/g, ' ').trim().slice(0, 200);
}
const fill = (text, source, lenient) => text.replace(TOKEN, (_all, inner) => {
  const [name, kind = 'text'] = inner.trim().split('|').map(part => part.trim());
  const value = read(source, name);
  return format(lenient && value === undefined ? null : value, kind);
});
export function render(template, results) {
  // Lists first, with their text set aside, so text that came from the data is never read as part of the template.
  const parts = [];
  const text = template.replace(EACH, (_all, path, body) => {
    const rows = read(results, path);
    if (rows === null) parts.push('not available');
    else if (!Array.isArray(rows)) bad('the data changed shape');
    else parts.push(!rows.length ? 'None.' : rows.slice(0, ROWS).map(row => fill(body, row, true).trim()).join('\n') + (rows.length > ROWS ? '\nand ' + (rows.length - ROWS) + ' more' : ''));
    return '\u0000' + (parts.length - 1) + '\u0000';
  });
  return text.split('\u0000').map((part, index) => (index % 2 ? parts[Number(part)] : fill(part, results, false))).join('').trim();
}

// ---------- running ----------
async function usableActions(ctx) {
  const { actions, allowed } = await import('./actions.mjs'); // actions.mjs loads Jose, so this waits until it is needed
  const scopes = Object.assign(new Set(ctx.scopes || []), { caller: ctx.caller, person: ctx.person });
  return new Map(actions.filter(entry => CATALOG.has(entry.name) && entry.mcp && entry.risk === 'read' && entry.annotations?.readOnlyHint === true && !entry.ownerOnly && !entry.chatOnly
    && entry.enabled(ctx.env) && allowed(entry, scopes)).map(entry => [entry.name, entry]));
}
const cappedSteps = (steps, usable) => new Set(steps.filter(step => usable.get(step.action)?.inputSchema?.properties?.limit).map(step => step.id));
async function runSteps(steps, { ctx, usable, period, now }) {
  const dates = period ? periodDates(period, now) : null, results = {};
  for (const step of steps) {
    ctx.signal?.throwIfAborted();
    const entry = usable.get(step.action) || bad('tool not available');
    const args = Object.fromEntries(Object.entries(step.args).map(([name, value]) => [name, value && typeof value === 'object' ? dates?.[value.period] ?? bad('period does not fit') : value]));
    validateArguments(entry.inputSchema || {}, args);
    results[step.id] = await entry.run(args, ctx);
  }
  return results;
}
const LABEL = name => name.replace(/_/g, ' ');
function answerText(routine, results, period, now, built) {
  const all = Object.values(results), dates = period ? periodDates(period, now) : null;
  const notes = [...(dates ? [LABEL(period) + (dates.from === dates.end ? ' (' + dates.from + ')' : ' (from ' + dates.from + ')')] : []),
    ...(all.some(item => item?.truncated === true || item?.hasMore === true) ? ['this is only part of the list'] : []), ...(all.some(item => item?.stale === true) ? ['some of this is older data'] : []), ...(all.some(item => item?.mode === 'sample' || item?.source === 'sample') ? ['sample data'] : [])];
  return render(routine.template, results) + '\n\n' + (notes.length ? 'Period and data: ' + notes.join(', ') + '.\n' : '') +
    (built ? 'You asked this before, so I saved it as routine ' + routine.id + '. ' : 'Routine ' + routine.id + ' ("' + routine.question + '"), fresh data. ') + 'Say "forget routine ' + routine.id + '" to drop it.';
}

// ---------- building, once ----------
const PLAN = 'You choose read-only tools that answer a repeated question from an A2Z Construction Services employee. Return JSON {"supported": boolean, "steps": [{"id": "a", "action": string, "args": object}]}. ' +
  'Use one step when one is enough and at most three, with ids a, b, c in order. Use only the listed tools and arguments. ' +
  'When period is given, never write a date: use {"period": "from"}, {"period": "to"}, {"period": "end"}, {"period": "date"} (one day) or {"period": "month"} as the argument value. "to" stops at today, "end" is the last day of the whole period. ' +
  'Other text arguments must be a listed choice, "me", "unassigned", or words copied from the question. Set supported to false when the tools cannot answer exactly this question, when it needs filtering or arithmetic they do not do, or when it needs an opinion.';
const TEMPLATE = 'You write a short plain-text answer template for a repeated question. You get the question and the shape of the data, not the data. Return JSON {"supported": boolean, "template": string}. ' +
  'Insert a value with {{path}} or {{path|format}}; formats are text, number, money, date, count (length of a list). Repeat rows with {{#each path}}- {{field}}: {{field|money}}{{/each}}, fields relative to the row. ' +
  'Use only listed paths. Never type a figure or a date yourself. Lead with the answer. Set supported to false when these fields do not answer exactly this question.';

// The shape only: names and types. No customer, crew or money value goes to the model here.
export function shapeOf(value, path, out = []) {
  if (out.length >= 160) return out;
  if (Array.isArray(value)) {
    out.push(path + ': list');
    const row = value.find(item => item && typeof item === 'object' && !Array.isArray(item));
    if (row) out.push(...shapeOf(row, '', []).slice(0, 25).map(line => path + '[] field ' + line.replace(/^\./, '')));
  } else if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value).slice(0, 40)) if (/^[A-Za-z_]\w{0,60}$/.test(name) && path.split('.').length < 7) shapeOf(item, path + '.' + name, out);
  } else out.push(path + ': ' + (value === null ? 'unknown' : typeof value));
  return out;
}

async function build(question, period, { ctx, now }) {
  const usable = await usableActions(ctx);
  if (!usable.size) bad('no tools');
  const ask = (system, input) => groqJson(system, input, { env: ctx.env, fetchImpl: ctx.fetchImpl, openStore: ctx.openStore, maxTokens: 1500, timeoutMs: 6000 }).then(({ value }) => (value.supported === true ? value : bad('not supported')));
  const plan = await ask(PLAN, { question, period, tools: [...usable.values()].map(entry => ({ name: entry.name, about: entry.description.slice(0, 260), args: entry.inputSchema?.properties || {}, required: entry.inputSchema?.required || [] })) });
  const { steps } = checkProgram({ version: 1, steps: plan.steps }, { usable, question, period });
  const results = await runSteps(steps, { ctx, usable, period, now });
  const { template } = await ask(TEMPLATE, { question, period, steps: steps.map(({ id, action }) => ({ id, action })), fields: steps.flatMap(step => shapeOf(results[step.id], step.id)) });
  checkTemplate(template, steps, cappedSteps(steps, usable));
  render(template, results); // must work on real data before it is kept
  return { program: { version: 1, steps }, template, results };
}

// ---------- what Jose calls ----------
// Before the normal path. Returns { reply, routine } or null. ctx is the tool context; userId names the person.
export async function routineAnswer(text, { ctx, store, userId, canBuild, now = Date.now(), buildMs = BUILD_MS }) {
  const asked = questionShape(text);
  if (!asked) return null;
  const key = routinesKey(userId), hash = sha(userId + '\n' + asked.shape);
  const state = (await store.getWithMetadata(key, { type: 'json' }))?.data || empty();
  const routine = state.routines.find(item => item.hash === hash);
  if (routine) {
    try {
      const usable = await usableActions(ctx);
      checkProgram(routine.program, { usable, question: routine.question, period: asked.period });
      checkTemplate(routine.template, routine.program.steps, cappedSteps(routine.program.steps, usable));
      const reply = answerText(routine, await runSteps(routine.program.steps, { ctx, usable, period: asked.period, now }), asked.period, now, false);
      await touch(store, key, hash, now, true);
      return { reply, routine: { id: routine.id } };
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      await touch(store, key, hash, now, false);
      return null;
    }
  }
  const before = state.seen[hash];
  if (!before || before.at < now - SEEN_MS || before.tries >= 2 || !canBuild) return null;
  let timer;
  try {
    const work = build(text, asked.period, { ctx, now });
    work.catch(() => {}); // it may finish after the time limit
    const made = await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Routine build timed out')), buildMs); })]);
    let saved;
    await update(store, key, empty, data => {
      data.routines = data.routines.filter(item => item.hash !== hash).sort((a, b) => b.lastRunAt - a.lastRunAt).slice(0, MAX_ROUTINES - 1);
      saved = { id: data.next++, hash, question: String(text).trim().slice(0, 200), program: made.program, template: made.template, createdAt: now, lastRunAt: now, runs: 1, fails: 0 };
      data.routines.push(saved);
      delete data.seen[hash];
    });
    return { reply: answerText(saved, made.results, asked.period, now, true), routine: { id: saved.id, built: true } };
  } catch {
    await update(store, key, empty, data => { if (!data.seen[hash]) return false; data.seen[hash].tries = (data.seen[hash].tries || 0) + 1; }).catch(() => {});
    return null;
  } finally { clearTimeout(timer); }
}

const touch = (store, key, hash, now, ok) => update(store, key, empty, data => {
  const item = data.routines.find(entry => entry.hash === hash);
  if (!item) return false;
  if (ok) Object.assign(item, { lastRunAt: now, runs: item.runs + 1, fails: 0 });
  else if (++item.fails >= MAX_FAILS) data.routines = data.routines.filter(entry => entry !== item); // broken for good: it can be built again
}).catch(() => {});

// After a normal answer: remember, as a hash only, that this was asked once.
export async function noteQuestion(text, { store, userId, now = Date.now() }) {
  const asked = questionShape(text);
  if (!asked) return;
  const hash = sha(userId + '\n' + asked.shape);
  await update(store, routinesKey(userId), empty, data => {
    if (data.routines.some(item => item.hash === hash) || data.seen[hash]?.at > now - SEEN_MS) return false;
    data.seen = Object.fromEntries([...Object.entries(data.seen).filter(([, item]) => item.at > now - SEEN_MS).sort((a, b) => a[1].at - b[1].at).slice(-(MAX_SEEN - 1)), [hash, { at: now, tries: 0 }]]);
  });
}

const LIST = /^\s*(?:jose[,\s]+)?(?:please\s+)?(?:(?:list|show)(?: me)?|what are|which are|what|tell me)\s+(?:all\s+)?(?:my|your|the)?\s*(?:saved\s+)?routines(?:\s+do (?:i|you) have)?[\s.!?]*$/i;
const FORGET = /^\s*(?:jose[,\s]+)?(?:please\s+)?(?:forget|delete|remove|drop)\s+(?:(all)(?:\s+of)?(?:\s+my)?\s+routines|(?:my\s+|the\s+)?routine\s+(?:number\s+|#\s*)?(\d{1,6}))[\s.!]*$/i;
export const routineCommand = text => LIST.test(text) || FORGET.test(text);
export async function runRoutineCommand(text, { store, userId }) {
  const key = routinesKey(userId), forget = FORGET.exec(text);
  if (forget) {
    let removed = 0;
    await update(store, key, empty, data => {
      const keep = forget[1] ? [] : data.routines.filter(item => item.id !== Number(forget[2]));
      removed = data.routines.length - keep.length;
      if (!removed) return false;
      data.routines = keep;
    });
    return { reply: removed ? (forget[1] ? 'Done. I forgot all ' + removed + ' of your routines.' : 'Done. I forgot routine ' + forget[2] + '.') : forget[1] ? 'You have no saved routines.' : 'You have no routine ' + forget[2] + '.' };
  }
  const routines = (await store.getWithMetadata(key, { type: 'json' }))?.data?.routines || [];
  if (!routines.length) return { reply: 'You have no saved routines. When you ask me the same kind of question twice, I save it as one.' };
  return { reply: 'Your routines:\n' + [...routines].sort((a, b) => a.id - b.id).map(item => item.id + '. ' + item.question + ' (reads ' + item.program.steps.map(step => step.action).join(', ') + ')').join('\n') + '\nSay "forget routine" and the number to drop one.' };
}
