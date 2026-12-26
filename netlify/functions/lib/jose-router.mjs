// Picks the system that answers a spoken turn, before the Desk handler runs.
//
// voice.mjs calls routeTurn() once per turn. It returns null (nothing special, carry on), or one of:
//   { answer, task }            Jose answers now (email task, capability question, awarded jobs list, external message check)
//   { rewrite, note, task }     the turn was a half answer ("the most recent one from Lacy Construction"); the Desk handler runs
//                               on the completed request and the note is said first
//   { skipDesk, source, task }  the question belongs to the dispatch report, not the Desk
// Every upstream call goes through the lookup cache (per user, scope, source and query) and the failed-query guard.
// Nothing here writes to the Desk. The only write is an email DRAFT saved after an exact confirm; email is never sent.
import { ExposedError } from './http.mjs';
import { draftInput, inboxPage, mailFeed } from './mail-feed.mjs';
import { findJobs as edgeFindJobs, readTexts as edgeReadTexts } from './edge.mjs';
import { scopeOf, staleNote, wantsFresh } from './lookup-cache.mjs';
import { deskRead } from './jose-desk-read.mjs';
import { addressQueries, sameAddress } from './jose-task.mjs';
import { isMailFollowUp, isMailRead, mailReadTurn } from './jose-mail-read.mjs';
import { forgetContact, saveContact, savedContacts } from './jose-learning.mjs';
import { capabilityAnswer, capabilities, classifyFailure, continuesDraft, emailTurn, externalMessageClaim, FAILURE_WORDS, guardCheck, guardRecord, isDispatchQuestion,
  isEmailDraftStart, isNewRequest, matchContacts, nameKey, newEmailTask, parseLookup, pickMostRecent, TASK_MS } from './jose-task.mjs';

const SOURCE_NAME = { estimating: 'the Estimating Desk', awarded: 'the awarded jobs', dispatch: 'the dispatch board', texts: 'texts', email: 'the mailbox' };
const stageOf = job => String(job.stage || '').toLowerCase();
const describeJob = job => [job.name, job.stage, job.companyName].filter(Boolean).join(', ');
const liveTask = (task, now) => (task && now - (task.updatedAt || 0) < TASK_MS ? task : null);

// "Art Jr." <artjr@x.test> -> { name, email }
function fromHeader(value) {
  const text = String(value || '');
  const email = /<?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>?/.exec(text)?.[1];
  const name = text.replace(/<[^>]*>/g, '').replace(/"/g, '').replace(email || '', '').trim();
  return email ? { name: name || '', email: email.toLowerCase() } : null;
}
function configuredContacts(env) {
  try {
    const list = JSON.parse(env.JOSE_EMAIL_CONTACTS || '[]');
    return Array.isArray(list) ? list.filter(c => c && typeof c.name === 'string' && /@/.test(c.email || '')).map(c => ({ name: c.name, email: String(c.email).toLowerCase() })).slice(0, 200) : [];
  } catch { return []; }
}
// Contacts Jose may address a draft to: the configured list, recent senders in the mailbox this sign-in can read, and staff names (no address).
export async function contactsFor(deps, mailbox) {
  const { env, fetchImpl, cache, user, scope, directory, access } = deps;
  // Addresses this caller told Jose to remember come first, so a correction wins over the configured list.
  let saved = [];
  try { saved = (await cache.read({ user, scope, source: 'jose-contacts', query: '' }, 'contact', () => savedContacts(deps, user))).value; } catch { /* storage down: use the other lists */ }
  const taught = new Set(saved.map(c => nameKey(c.name)));
  const known = [...saved, ...configuredContacts(env).filter(c => !taught.has(nameKey(c.name)))].map(c => ({ ...c, known: true })); // saved or set up by a person, not read from mail
  let senders = [];
  if (access.mailbox && env.MCP_MAIL_TOKEN) {
    try {
      const { value } = await cache.read({ user, scope, source: 'mail-senders', query: mailbox || 'shared' }, 'contact', async () => {
        const { messages } = await inboxPage({ token: env.MCP_MAIL_TOKEN.trim(), fetchImpl, mailbox });
        return messages.map(message => fromHeader(message.from)).filter(Boolean);
      });
      senders = value;
    } catch { senders = []; }
  }
  const have = new Set([...known, ...senders].map(c => nameKey(c.name)));
  const staff = (directory?.users || []).filter(u => u.active && !have.has(nameKey(u.name))).map(u => ({ name: u.name, email: '' }));
  return [...known, ...senders, ...staff];
}

async function emailRoute(text, deps, task, now) {
  const { env, access, user, fetchImpl, cache } = deps;
  const { can } = capabilities(env, access);
  if (!access.mailbox) return { answer: "This sign-in doesn't have mailbox access, so I can't draft email.", task: null };
  // The caller's own mailbox, from the verified session. No mailbox: no contacts and no draft, and Jose says why.
  let mailbox;
  try { mailbox = await deps.mailbox(); }
  catch (error) { return { answer: "I can't draft email for you. " + (error instanceof ExposedError ? error.message : 'Your mailbox could not be looked up.'), task: null, source: 'email' }; }
  const contacts = await contactsFor(deps, mailbox);
  const live = liveTask(task, now);
  const base = live?.action === 'draft_email' ? live : newEmailTask(now, text);
  const turn = emailTurn(text, base, { now, contacts, userKey: user + '|' + (mailbox || 'shared'), canDraft: can.emailDraft });
  if (!turn.confirmed) return { answer: turn.answer, task: turn.task, source: 'email', ...(turn.repeated ? { repeated: true } : {}) };
  const pending = turn.confirmed;
  if (turn.task.saved?.includes(pending.id)) return { answer: 'That draft is already saved. Nothing new was written.', task: null };
  try {
    const draft = draftInput({ ...pending.draft, id: pending.id });
    const result = await mailFeed('draft', { token: env.MCP_MAIL_DRAFT_TOKEN.trim(), fetchImpl, mailbox, draft });
    if (result.status === 'draft_saved' && result.id === draft.id) {
      cache.invalidate(user);
      const done = 'Done. The draft is in your Drafts. I did not send it.';
      const { recipient, address, spokenAddress } = turn.task;
      // An address the caller spelled out is worth keeping, but only when they say so.
      if (spokenAddress && recipient && !/@/.test(recipient) && !contacts.some(c => c.email === address && nameKey(c.name) === nameKey(recipient))) {
        return { answer: done + ' Want me to remember ' + address + ' for ' + recipient + '?', task: { action: 'save_contact', name: recipient, email: address, saved: [pending.id], updatedAt: now }, source: 'email', finished: true };
      }
      return { answer: done, task: { action: 'idle', saved: [pending.id], updatedAt: now }, source: 'email', finished: true };
    }
    // Same draft id on a retry, so a second try cannot create a second draft.
    return { answer: "The mailbox didn't confirm the draft was saved. Say confirm to try again.", task: turn.task };
  } catch (error) {
    return { answer: (error.mailError || error instanceof ExposedError ? error.message : 'The mailbox did not answer, so I do not know if the draft saved.') + ' Say confirm to try again.', task: turn.task };
  }
}

// ---------- job lists and contractor lookups through the job search (edge worker) ----------
export async function searchJobs(deps, query, options, { fresh = false } = {}) {
  const { env, fetchImpl, signal, cache, user, scope } = deps;
  const key = { user, scope, source: 'jobs', query: JSON.stringify([query, options.won || false, options.pipelines || 'all', options.limit, options.list || false]) };
  return cache.read(key, options.list ? 'list' : 'job', () => edgeFindJobs(query, options, { env, fetchImpl, signal }), { fresh });
}
const failureOf = error => classifyFailure({ status: error?.status, error });

async function awardedList(text, deps, task, now) {
  const { env, access } = deps;
  const kind = parseLookup(text).list || 'awarded';
  if (!capabilities(env, access).can.jobSearch || !access.admin) return { answer: FAILURE_WORDS.denied(SOURCE_NAME.awarded), task };
  const guard = guardCheck(task, 'awarded', kind, now);
  if (guard.repeat) return { answer: 'I already tried that and it did not work (' + guard.reason.replace('_', ' ') + '). Ask for one job by name or address, or say refresh to try again.', task };
  try {
    const { value, cache: how, ageMs } = await searchJobs(deps, '', { won: true, limit: 8, list: true, pipelines: ['demo'] }, { fresh: wantsFresh(text) });
    const jobs = (value.jobs || []).filter(job => kind !== 'active' || (stageOf(job) !== 'job completed' && job.status !== 'lost'));
    if (!jobs.length) return { answer: 'No ' + (kind === 'active' ? 'active' : 'awarded') + ' jobs came back from the job search. That is an empty result, not an error.', task: guardRecord(task, 'awarded', kind, 'no_results', now), source: 'awarded' };
    const shown = jobs.slice(0, 5);
    return {
      answer: (kind === 'active' ? 'Active jobs' : 'Awarded jobs') + ': ' + shown.map(describeJob).join('. ') + '.' +
        (jobs.length > shown.length ? ' There are ' + (jobs.length - shown.length) + ' more. Name one to open it.' : '') +
        (value.truncated || jobs.length >= 8 ? ' This list is capped, so it may be incomplete.' : '') + (how === 'stale' ? staleNote(ageMs) : ''),
      task: guardRecord(task, 'awarded', kind, 'none', now), source: 'awarded',
    };
  } catch (error) {
    const reason = failureOf(error);
    return { answer: FAILURE_WORDS[reason](SOURCE_NAME.awarded) + (reason === 'upstream' ? ' Try again in a moment.' : ''), task: guardRecord(task, 'awarded', kind, reason, now), source: 'awarded' };
  }
}

// "The most recent one from Lacy Construction" while Jose is waiting for a job: find that contractor's newest job and carry on with it.
async function contractorStep(text, deps, task, now) {
  const found = parseLookup(text);
  const who = found.contractor || found.person;
  if (!who) return null;
  const source = 'estimating';
  const guard = guardCheck(task, source, who, now);
  if (guard.repeat) {
    return { answer: 'I already searched for ' + who + ' (' + guard.reason.replace('_', ' ') + '). Give me the street address or the job name, or ask for the awarded jobs.', task, source };
  }
  const forChange = task?.action === 'change_order' || found.kind === 'change_order';
  try {
    const { value, cache: how, ageMs } = await searchJobs(deps, who, { won: forChange, limit: 8, pipelines: forChange ? ['demo'] : undefined }, { fresh: wantsFresh(text) });
    // The search matches names loosely. Only rows that really carry this contractor or person count.
    const rows = (value.jobs || []).filter(job => nameKey(job.companyName + ' ' + job.contactName + ' ' + job.name).includes(nameKey(who)));
    if (!rows.length) return { answer: FAILURE_WORDS.no_results(SOURCE_NAME[source]) + ' Try the street address or another spelling.', task: guardRecord(task, source, who, 'no_results', now), source };
    const lead = forChange ? 'draft a change order on ' : deps.session?.deskContext?.joseIntent === 'bid' ? 'write the bid for ' : 'status of ';
    const wants = found.recency === 'latest' || rows.length > 1;
    if (!wants) return { rewrite: lead + rows[0].name, note: '', task: guardRecord(task, source, who, 'none', now), source };
    const best = pickMostRecent(rows, 'jobs');
    if (best.none) return { answer: 'I found ' + rows.length + ' jobs for ' + who + ' but none has a date, so I cannot say which is newest: ' + rows.slice(0, 3).map(job => job.name).join('; ') + '. Which one?', task: guardRecord(task, source, who, 'none', now), source };
    if (best.tie) return { answer: 'Two jobs for ' + who + ' were updated at the same time: ' + best.tie.map(job => job.name).join('; ') + '. Which one?', task: guardRecord(task, source, who, 'none', now), source };
    return {
      rewrite: lead + best.row.name,
      note: 'Newest for ' + who + ' by ' + best.label + ' is ' + best.row.name + '.' + (how === 'stale' ? staleNote(ageMs) : ''),
      task: guardRecord(task, source, who, 'none', now), source,
    };
  } catch (error) {
    const reason = failureOf(error);
    return { answer: FAILURE_WORDS[reason](SOURCE_NAME[source]) + (reason === 'upstream' ? ' Try again in a moment, or give me the street address.' : ''), task: guardRecord(task, source, who, reason, now), source };
  }
}

// "Did you get my text?" Typed words in this call were received. Anything outside the call is only reported after it is read.
async function externalRoute(kind, text, deps, task, now) {
  const { env, access, fetchImpl, signal, cache, user, scope } = deps;
  const typed = 'I got what you said or typed in this call. ';
  if (kind === 'slack') return { answer: typed + "I can't read Slack from here, so I can't tell you whether a Slack message arrived.", task };
  if (kind === 'email') return { answer: typed + "I haven't looked in the mailbox. I can draft email but not search it from voice, so check the inbox for that one.", task };
  if (!capabilities(env, access).can.texts) return { answer: typed + "I can't read texts for this sign-in, so I can't tell you whether one arrived.", task };
  try {
    const { value } = await cache.read({ user, scope, source: 'texts', query: 'unread' }, 'texts', () => edgeReadTexts({ unread: true, limit: 3 }, { env, fetchImpl, signal }), { fresh: true });
    const list = value.conversations || [];
    return { answer: typed + (list.length ? 'I just checked your texts. Unread: ' + list.map(c => c.contactName).join(', ') + '.' : 'I just checked your texts and there are no unread ones, so I have not received a new text.'), task };
  } catch (error) {
    return { answer: typed + FAILURE_WORDS[failureOf(error)]('texts') + " So I can't confirm a text arrived.", task };
  }
}

const CAPABILITY_QUESTION = /\b(?:what (?:can|do) you (?:do|help)|what are you able to|your (?:capabilities|abilities)|what tools do you have)\b|^\s*(?:(?:hey|ok(?:ay)?)[,\s]+)*(?:jose[,\s]+)?(?:can|could) you (?:really |actually )?(?:send|e-?mail|draft|read|check|see|access) [^?]{0,40}\??\s*$/i;

// A hello or a thank you needs no report and no model.
const GREETING = /^(?:hi|hey|hello|good (?:morning|afternoon|evening))(?:[,\s]+(?:there|jose))*[.!\s]*$/i;
const THANKS = /^(?:ok(?:ay)?[,\s]+)?(?:thanks|thank you|thx)(?:[,\s]+(?:so much|a lot|jose))*[.!\s]*$/i;

export async function routeTurn(text, deps) {
  const now = deps.now ?? Date.now();
  const task = liveTask(deps.session?.task, now) || null;
  const t = String(text || '').trim();
  if (task?.action === 'save_contact') {
    if (/^(?:(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please)[,.!\s]*)+(?:do(?: it| that)?|please|save it|remember it|go ahead)?[.!\s]*$/i.test(t)) {
      try {
        await saveContact(deps, deps.user, task, now);
        deps.cache.invalidate(deps.user);
        return { answer: 'Saved. Next time you say ' + task.name + ", I'll use " + task.email + '.', task: null, source: 'email' };
      } catch { return { answer: "I couldn't save that address. The draft is still in your Drafts.", task: null, source: 'email' }; }
    }
    if (/^(?:no|nope|nah|not now|no thanks?|don'?t)[.!\s]*$/i.test(t)) return { answer: "Okay, I won't keep it.", task: null, source: 'email' };
  }
  if (!task && !deps.session?.pending) {
    if (GREETING.test(t)) return { answer: 'Hey, this is Jose. What do you need?' };
    if (THANKS.test(t)) return { answer: 'You got it. Anything else?' };
  }
  const forget = /^(?:jose[,\s]+)?(?:please\s+)?forget\s+(.+?)(?:'s|s'|’s)?\s+(?:e-?mail(?: address)?|address)[.!\s]*$/i.exec(t)?.[1];
  if (forget && deps.access?.mailbox) {
    try {
      const removed = await forgetContact(deps, deps.user, forget);
      deps.cache.invalidate(deps.user);
      return { answer: removed ? 'Done. I forgot the address for ' + forget + '.' : "I don't have a saved address for " + forget + '.', task, source: 'email' };
    } catch { return { answer: "I couldn't reach my saved addresses. Try again in a moment.", task, source: 'email' }; }
  }
  // Calls only (deps.readMail). Before the capability and draft checks: "can you read my emails?" and "the latest email from Lacy" are questions about the inbox.
  if (deps.readMail && (isMailFollowUp(t, task) || isMailRead(t, { draftOpen: task?.action === 'draft_email' }))) return mailReadTurn(t, deps, task);
  if (CAPABILITY_QUESTION.test(t) && !isEmailDraftStart(t)) return { answer: capabilityAnswer(deps.env, deps.access, { readMail: deps.readMail }), task };
  const external = externalMessageClaim(t);
  if (external) return externalRoute(external, t, deps, task, now);

  // An email task in progress keeps short answers ("to Art Jr."). A different explicit request ends it.
  const emailOpen = task?.action === 'draft_email';
  if (isEmailDraftStart(t) || (emailOpen && (!isNewRequest(t) || continuesDraft(t)))) return emailRoute(t, deps, task, now);
  // An email list ends when the talk moves on, so "the first one" then means a job, not an email.
  const listOpen = task?.action === 'read_email';
  const carried = listOpen || (emailOpen && isNewRequest(t)) ? null : task;

  if (isDispatchQuestion(t)) return { skipDesk: true, source: 'dispatch', task: { ...(carried || {}), action: 'lookup', source: 'dispatch', updatedAt: now } };
  const parsed = parseLookup(t);
  // A person asked about right after a dispatch question is still a dispatch question.
  if (carried?.source === 'dispatch' && !isNewRequest(t) && parsed.person) return { skipDesk: true, source: 'dispatch', task: { ...carried, updatedAt: now } };
  if (parsed.list && /\b(?:jobs?)\b/i.test(t)) return awardedList(t, deps, carried, now);

  // Waiting for a job ("Create a change order." then "The most recent one from Lacy Construction.").
  if (!isNewRequest(t) && (parsed.contractor || parsed.person) && (deps.session?.deskContext?.joseNeedsJob || carried?.action === 'change_order')) {
    return contractorStep(t, deps, carried, now);
  }
  return listOpen ? { task: null } : null;
}

// Remember what Jose is waiting for after the Desk handler answered, so a short reply lands on the right task.
export function taskAfterDesk(task, state, now = Date.now()) {
  if (state?.joseNeedsJob) return { ...(task || {}), action: state.joseIntent === 'change' ? 'change_order' : state.joseIntent, awaiting: 'job', source: 'estimating', updatedAt: now };
  if (task?.action === 'change_order' || task?.awaiting === 'job') return { ...task, action: 'idle', awaiting: null, updatedAt: now };
  return task;
}

export { matchContacts, scopeOf };

// One Desk read with the guards around it. Returns { result, task }.
//   cache      same question by the same user inside its freshness window is answered from memory, concurrent copies share one request
//   variants   a spoken address is tried as "707 E Vermont Ave", then "707 vermont" (two calls at most)
//   fallback   when the Desk has no match, the job search (all pipelines) is tried once for the same address or name
//   guard      a query that already came back empty, denied or unsupported is not sent again for 5 minutes
export async function readDeskGuarded(options, deps, task, now = Date.now()) {
  const { env, fetchImpl, signal, cache, user, scope, access, operator } = deps;
  const source = 'estimating';
  const name = options.query || '';
  const state = { view: options.view, ...(name ? { query: name } : {}), offset: options.offset || 0 };
  const guard = name ? guardCheck(task, source, name, now) : { repeat: false };
  if (guard.repeat) {
    return { result: { answer: 'I already looked for ' + name + ' (' + guard.reason.replace('_', ' ') + ') and I am not repeating it. Give me the street address or the job name, or ask for the awarded jobs.', state: { ...state, missing: true }, reason: guard.reason }, task };
  }
  const fresh = wantsFresh(deps.text);
  const kind = String(options.view || '').startsWith('list_') ? 'list' : 'job';
  const run = opts => cache.read({ user, scope, source: 'desk', query: JSON.stringify(opts) }, kind,
    async () => { const r = await deskRead(opts, { env, fetchImpl, signal, actor: operator, capabilities: { env, access } }); return { ...r, cacheable: Boolean(r.verified || r.state?.choices) }; }, { fresh }).then(r => r.value);
  const variants = name && addressQueries(name).length ? addressQueries(name) : [name || undefined];
  let result;
  for (const q of variants.slice(0, 2)) {
    result = await run(q === undefined ? options : { ...options, query: q });
    if (result.verified || result.state?.choices || result.reason !== 'no_results') break;
  }
  if (result.reason === 'no_results' && name && capabilities(env, access).can.jobSearch) {
    try {
      const first = addressQueries(name)[0] || name;
      const { value } = await searchJobs(deps, first, { limit: 5 }, { fresh });
      const rows = (value.jobs || []).filter(job => !addressQueries(name).length || sameAddress(name, job.name));
      if (rows.length === 1) result = await run({ view: options.view || 'status', jobId: rows[0].id });
      else if (rows.length > 1) {
        result = { answer: 'Which one?\n' + rows.slice(0, 3).map((row, i) => (i + 1) + '. ' + describeJob(row)).join('\n'), state: { ...state, choices: rows.slice(0, 3).map(row => row.id), hasMore: false } };
      }
    } catch { /* the Desk answer stands; the search being down is not a reason to say the job does not exist */ }
  }
  const ok = result.verified || result.state?.choices;
  return { result, task: name ? guardRecord(task, source, name, ok ? 'none' : result.reason || 'upstream', now) : task };
}
