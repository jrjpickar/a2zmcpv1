// What Jose is in the middle of, and how short spoken turns fit into it.
//
// Pure functions, no I/O. voice.mjs keeps one task frame per call session. A frame holds the fields a half-finished request
// needs across turns (action, recipient, job, message, what Jose asked last), so "to Art Jr." after "draft an email" lands
// on the recipient instead of starting over. Spoken names and addresses are normalized here, failures are classified,
// and a failed lookup is remembered so the same query is not sent to the same system again and again.
import { createHash, randomUUID } from 'node:crypto';

export const TASK_MS = 10 * 60000;
export const EMAIL_PENDING_MS = 5 * 60000;

// ---------- names ----------
const SUFFIX_WORDS = { junior: 'jr', jr: 'jr', senior: 'sr', sr: 'sr', second: 'ii', third: 'iii' };
export const nameTokens = text => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean).map(word => SUFFIX_WORDS[word] || word);
export const nameKey = text => nameTokens(text).join(' ');
const distance = (a, b) => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length];
};
const isSuffix = token => ['jr', 'sr', 'ii', 'iii'].includes(token);

// Rank contacts against a spoken name. exact: every spoken word is in the contact's name. near: same shape but one word is a
// small edit away (a misheard first name). Anything near needs the caller to say yes before it is used.
export function matchContacts(spoken, contacts) {
  const want = nameTokens(spoken);
  if (!want.length) return { exact: [], near: [] };
  const exact = [];
  const near = [];
  for (const contact of contacts) {
    const have = nameTokens(contact.name);
    if (!have.length) continue;
    if (want.every(token => have.includes(token))) {
      // "Art" alone matches Art Jr. and Art Sr. The suffix the caller did not say is a real difference.
      exact.push({ contact, score: want.length === have.length ? 2 : 1 });
      continue;
    }
    const wantSuffix = want.find(isSuffix);
    const haveSuffix = have.find(isSuffix);
    if (wantSuffix !== haveSuffix) continue;
    const a = want.filter(token => !isSuffix(token));
    const b = have.filter(token => !isSuffix(token));
    if (a.length === b.length && a.every((token, i) => token === b[i] || (token.length >= 3 && b[i].length >= 3 && distance(token, b[i]) <= 2))) near.push({ contact });
  }
  const best = Math.max(0, ...exact.map(item => item.score));
  return { exact: exact.filter(item => item.score === best).map(item => item.contact), near: near.map(item => item.contact) };
}

// ---------- addresses ----------
const DIRECTION = { north: 'n', south: 's', east: 'e', west: 'w', n: 'n', s: 's', e: 'e', w: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw' };
const STREET_TYPE = { street: 'st', st: 'st', avenue: 'ave', ave: 'ave', av: 'ave', boulevard: 'blvd', blvd: 'blvd', road: 'rd', rd: 'rd', drive: 'dr', dr: 'dr', lane: 'ln', ln: 'ln',
  court: 'ct', ct: 'ct', place: 'pl', pl: 'pl', highway: 'hwy', hwy: 'hwy', way: 'way', parkway: 'pkwy', pkwy: 'pkwy', circle: 'cir', cir: 'cir', terrace: 'ter', ter: 'ter' };
const titleCase = word => word.length <= 3 && /^(?:n|s|e|w|ne|nw|se|sw|st|ave|blvd|rd|dr|ln|ct|pl|hwy|pkwy|way|cir|ter)$/.test(word) ? word[0].toUpperCase() + word.slice(1) : word.replace(/^./, c => c.toUpperCase());

// "707 East Vermont Avenue" and "707 E VERMONT AVE, ANAHEIM, CA 92805" are the same place.
export function normalizeAddress(text) {
  const raw = String(text || '').replace(/[‘’]/g, "'").trim();
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean);
  const head = /^(\d{1,6})\s+(.+)$/.exec(parts[0] || '');
  if (!head) return null;
  const tail = parts.slice(1).join(' ');
  const zip = /\b(\d{5})(?:-\d{4})?\b/.exec(tail)?.[1] || '';
  const state = /\b([A-Za-z]{2})\b(?=\s*\d{5}|\s*$)/.exec(tail)?.[1]?.toUpperCase() || '';
  const city = tail.replace(/\b\d{5}(?:-\d{4})?\b/, '').replace(/\b[A-Za-z]{2}\s*$/, '').replace(/[.\s]+$/, '').trim().toLowerCase();
  const words = head[2].toLowerCase().replace(/[.#]/g, '').split(/\s+/).filter(Boolean);
  let dir = '';
  if (words.length > 1 && DIRECTION[words[0]]) dir = DIRECTION[words.shift()];
  let type = '';
  if (words.length > 1 && STREET_TYPE[words.at(-1)]) type = STREET_TYPE[words.pop()];
  const street = words.join(' ');
  if (!street) return null;
  const number = head[1];
  const short = [number, dir && titleCase(dir), words.map(titleCase).join(' '), type && titleCase(type)].filter(Boolean).join(' ');
  return { number, dir, street, type, city, state, zip, short, core: number + ' ' + street, key: [number, dir, street, type].filter(Boolean).join(' ') };
}

// Same number and street. A missing direction, suffix, city or zip on one side does not make them different.
export function sameAddress(a, b) {
  const x = typeof a === 'string' ? normalizeAddress(a) : a;
  const y = typeof b === 'string' ? normalizeAddress(b) : b;
  if (!x || !y || x.number !== y.number || x.street !== y.street) return false;
  return (!x.dir || !y.dir || x.dir === y.dir) && (!x.type || !y.type || x.type === y.type) && (!x.city || !y.city || x.city === y.city) && (!x.zip || !y.zip || x.zip === y.zip);
}

// What to send to a search that matches text literally. At most two, most specific first, so a failed lookup costs two calls, not a scan.
export function addressQueries(text) {
  const a = normalizeAddress(text);
  if (!a) return [];
  return [...new Set([a.short, a.core])];
}

// ---------- what the caller is asking about ----------
const COMPANY_WORD = /\b(?:inc|llc|corp|co|company|construction|builders?|building|contracting|contractors?|group|services|enterprises|partners|properties|development|developers?|engineering|industries|holdings|realty|management)\b/i;
const RECENCY = /\b(?:most recent|latest|newest|last)\b/i;
const DISPATCH = /\b(?:dispatch(?: board)?|crew schedule|who(?:'s| is) (?:working|out|on (?:site|the schedule))|manpower|workforce|crew assignments?|schedule board)\b/i;

// "the most recent one from Lacy Construction" -> { recency: 'latest', contractor: 'Lacy Construction' }
// "for the job for Braden Stephenson" -> { person: 'Braden Stephenson' }
export function parseLookup(text) {
  const t = String(text || '').replace(/[‘’]/g, "'").trim().replace(/[?.!]+$/, '');
  const out = {};
  if (RECENCY.test(t)) out.recency = 'latest';
  if (/\bchange[- ]?orders?\b|\bcos?\b/i.test(t)) out.kind = 'change_order';
  const address = normalizeAddress(/\b\d{1,6}\s+[\p{L}\p{N}.'#, -]+$/u.exec(t)?.[0] || '');
  if (address) out.address = address;
  const who = /\b(?:from|by|with|for|of)\s+(?:the\s+)?(?:job\s+(?:for|from|of)\s+)?([\p{L}][\p{L}\p{N}&.' -]{1,60})$/iu.exec(t)?.[1]?.trim();
  if (who && !address && !/^(?:me|us|it|this|that|them|now|today|one|the job)$/i.test(who)) {
    if (COMPANY_WORD.test(who)) out.contractor = who;
    else out.person = who;
  }
  if (/\b(?:all|every|each)\b[^?.!]*\b(?:active|open|current|live)\b[^?.!]*\bjobs?\b|\bactive jobs\b/i.test(t)) out.list = 'active';
  else if (/\bawarded\b|\bwon jobs?\b/i.test(t)) out.list = 'awarded';
  return out;
}

// Which system answers this. Never guessed from a name alone.
export function sourceFor(text) {
  const t = String(text || '');
  if (DISPATCH.test(t)) return 'dispatch';
  if (/\b(?:slack)\b/i.test(t)) return 'slack';
  if (/\b(?:e-?mails?|inbox|draft)\b/i.test(t) && !/\b(?:change[- ]?orders?|proposal)\b/i.test(t)) return 'email';
  if (/\b(?:texts?|sms)\b/i.test(t)) return 'texts';
  if (/\bawarded\b|\bwon jobs?\b/i.test(t)) return 'awarded';
  if (/\b(?:estimating desk|jobs?|bids?|proposals?|estimates?|takeoffs?|cost sheets?|change[- ]?orders?|opportunit(?:y|ies)|leads?)\b/i.test(t)) return 'estimating';
  return null;
}
export const isDispatchQuestion = text => DISPATCH.test(String(text || ''));

// "Most recent" always means one date, and Jose says which: a change order by when it was created, a job by its last stage change.
export const RECENT_BY = Object.freeze({ change_orders: 'createdAt', jobs: 'updatedAt' });
const stamp = value => { const ms = Date.parse(value || ''); return Number.isNaN(ms) ? null : ms; };
export function pickMostRecent(rows, kind = 'jobs') {
  const field = RECENT_BY[kind] || 'updatedAt';
  const dated = rows.map(row => ({ row, at: stamp(row[field] ?? row.updatedAt ?? row.createdAt) })).filter(item => item.at !== null).sort((a, b) => b.at - a.at);
  const label = field === 'createdAt' ? 'created date' : 'last update';
  if (!dated.length) return { none: true, label };
  if (dated[1] && dated[1].at === dated[0].at) return { tie: dated.filter(item => item.at === dated[0].at).map(item => item.row).slice(0, 3), label };
  return { row: dated[0].row, label };
}

// An explicit new request replaces whatever Jose was waiting on. An answer to Jose's last question does not.
const NEW_REQUEST = /^\s*(?:(?:hey|hi|ok(?:ay)?|so|now|alright)[,\s]+)*(?:jose[,\s]+)?(?:(?:can|could|would) you\s+|i need you to\s+|i want you to\s+|please\s+)*(?:pull(?: up)?|list|show|look(?: on| at| up| in)?|check|what|which|who|how many|find|search|create|draft|make|start|open|get me|give me|go to|switch to|forget (?:that|it))\b/i;
export const isNewRequest = text => NEW_REQUEST.test(String(text || ''));
// "Draft it", "or write it up" continue the email that is open.
export const continuesDraft = text => /^\s*(?:(?:or|and|just|please|yes|yeah|ok(?:ay)?)[,\s]+)*(?:draft|write|compose|start) (?:it|that|one)(?: up)?(?: for me)?[.!?\s]*$/i.test(String(text || ''));

// "How many proposals were sent this month?" is about the company's numbers, not one job.
export const isCountQuestion = text => {
  const t = String(text || '');
  return /\b(?:how many|number of|total (?:number of )?|count of)\s+(?:\w+\s+){0,2}?(?:proposals?|bids?|leads?|jobs?|wins?|estimates?|deals?)\b/i.test(t)
    && !/\b(?:change[- ]?orders?|this|that|same) (?:job|bid|project|proposal|one)\b|\bchange[- ]?orders?\b|\b\d{1,6}\s+[NSEW]?\.?\s*[A-Z][a-z]+/.test(t)
    && !/\b(?:for|on|from|at|with)\s+(?!the (?:month|week|year|day|company)\b|us\b|a2z\b|today\b|this\b|last\b|all\b|january|february|march|april|may\b|june|july|august|september|october|november|december)\p{L}/iu.test(t);
};

// ---------- failures ----------
// One word for why a lookup did not produce a record, so the answer can say the right thing and retries can be decided.
export function classifyFailure({ status, code, error } = {}) {
  if (!status && !code && !error) return 'none';
  if (status === 401 || status === 403 || /^(?:access|highlevel_auth|bridge_key)/.test(code || '')) return 'denied';
  if (status === 404 || status === 405 || /^(?:bridge_version|bridge_config)$/.test(code || '') || code === 'unsupported') return 'unsupported';
  if (status === 204 || code === 'no_match' || code === 'missing') return 'no_results';
  if (status >= 500 || status === 429 || error?.name === 'TimeoutError' || /timeout|unavailable|lookup_failed|search_limit|highlevel_unavailable/.test(code || '')) return 'upstream';
  return 'upstream';
}
export const FAILURE_WORDS = {
  no_results: source => 'I searched ' + source + ' and found nothing for that.',
  denied: source => "This sign-in doesn't have access to " + source + '.',
  unsupported: source => "I can't do that against " + source + ' from here.',
  upstream: source => source + " didn't answer, so I can't say whether it exists.",
};

// A query that already came back empty, denied or unsupported is not sent again for 5 minutes. An upstream failure gets one retry.
const GUARD_MS = 5 * 60000;
export const queryKey = (source, query) => source + ':' + nameKey(query).slice(0, 120);
export function guardCheck(task, source, query, now = Date.now()) {
  const entry = task?.failed?.[queryKey(source, query)];
  if (!entry || entry.at < now - GUARD_MS) return { repeat: false };
  return { repeat: entry.reason !== 'upstream' || entry.n >= 2, reason: entry.reason };
}
export function guardRecord(task, source, query, reason, now = Date.now()) {
  const failed = Object.fromEntries(Object.entries(task?.failed || {}).filter(([, value]) => value.at >= now - GUARD_MS).slice(-9));
  const key = queryKey(source, query);
  if (reason === 'none') { delete failed[key]; return { ...task, failed }; }
  failed[key] = { reason, at: now, n: (failed[key]?.n || 0) + 1 };
  return { ...task, failed };
}

// ---------- capabilities ----------
// What Jose says he can do comes from what is configured and allowed, never from a fixed sentence.
// readMail: this surface can read email out loud (calls). Chat clients use the mailbox tools instead.
export function capabilities(env, access = {}, { readMail = false } = {}) {
  const desk = Boolean(env.ESTIMATING_URL && env.ESTIMATING_ACTION_KEY);
  const edge = Boolean(env.EDGE_URL && env.EDGE_KEY);
  const can = {
    deskRead: desk && Boolean(access.admin),
    deskWrite: desk && Boolean(access.admin),
    jobSearch: edge,
    texts: edge && Boolean(access.mailbox),
    emailRead: Boolean(env.MCP_MAIL_TOKEN) && Boolean(access.mailbox),
    emailDraft: Boolean(env.MCP_MAIL_DRAFT_TOKEN) && Boolean(access.mailbox),
    dispatchReport: Boolean(env.MCP_KEY),
    slackRead: false,
    emailSend: false,
  };
  const list = [];
  if (can.deskWrite) list.push('create a lead', 'write a bid as you describe it', 'have the AI write the bid', 'draft a change order', 'start the estimate', 'fill the cost sheet', 'generate the proposal or CO');
  if (can.deskRead) list.push('look up a job in the Estimating Desk');
  else if (can.jobSearch) list.push('find a job by address');
  if (can.texts) list.push('read texts');
  if (readMail && can.emailRead) list.push('read your email when you say check my email');
  if (can.emailDraft) list.push('save an email draft');
  if (can.dispatchReport) list.push("report today's dispatch and the operating numbers");
  return { can, list };
}
export function capabilityAnswer(env, access, options) {
  const { list } = capabilities(env, access, options);
  const join = list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list.at(-1);
  return (list.length ? 'Right now I can ' + join + '. ' : "Nothing is enabled for this sign-in. ") + "I never send email or messages myself, and I can't read Slack.";
}

// ---------- typed input and external messages ----------
// "Did you get my text?" can mean what was typed into this call, or an SMS, Slack message or email sent somewhere else.
export function externalMessageClaim(text) {
  const t = String(text || '');
  if (!/\b(?:did|have|has)\s+you\s+(?:get|got|see|receive|read|find)\b|\b(?:i|we)\s+(?:just\s+)?(?:sent|texted|messaged|e-?mailed|slacked|dm'?d)\b|\bcheck (?:if|whether) (?:i|we|he|she|they)\b/i.test(t)) return null;
  if (/\bslack\b/i.test(t)) return 'slack';
  if (/\b(?:e-?mail(?:ed|s)?|inbox)\b/i.test(t)) return 'email';
  if (/\b(?:text(?:ed|s)?|sms)\b/i.test(t) && !/\btyped\b/i.test(t)) return 'texts';
  return null;
}

// ---------- email draft task ----------
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const draftHash = ({ to, subject, body }) => hash({ to, subject: subject || '', body });
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const DRAFT_START = /\b(?:draft|write|compose|prepare|start|put together|create)\b[^.?!]{0,30}?\b(?:e-?mail|message|note)\b|\be-?mail\s+(?!me\b)(?:to\s+)?[\p{L}]/iu;
export const isEmailDraftStart = text => DRAFT_START.test(String(text || '')) && !/\b(?:change[- ]?orders?|proposal)\b/i.test(text) && !/\b(?:read|search|find|check|show)\b[^.?!]{0,20}\be-?mails?\b/i.test(text);
const stripFiller = text => String(text || '').replace(/^\s*(?:(?:hey|hi|ok(?:ay)?|so|and|now|no|yes|yeah|actually|um|uh)[,\s]+)*(?:jose[,\s]+)?/i, '').trim();
const cleanName = value => String(value || '').replace(/[.!?]+$/, '').replace(/^(?:to|for)\s+/i, '').replace(/\b(?:please|thanks?)\b/gi, '').replace(/\s+/g, ' ').trim();

// Pull the recipient and message out of the opening request: "draft an email to Art Jr. about the permit".
export function emailFields(text) {
  const t = stripFiller(text).replace(/[‘’]/g, "'").replace(EMAIL, ' ');
  const address = EMAIL.exec(String(text))?.[0];
  const stop = '(?=\\s+(?:at|about|saying|that says|that|regarding|re|asking|telling|and\\b|with|because)\\b|[,.]|$)';
  const name = '((?!the\\b|a\\b|an\\b|my\\b|our\\b|me\\b|us\\b|you\\b|myself\\b|it\\b)[\\p{L}][\\p{L}.\' -]{0,40}?)';
  // "draft an email to Art Jr. about ..." (the recipient follows the noun, so "I need you to draft" is not read as "to").
  const after = new RegExp('\\b(?:e-?mail|message|note)\\b[^.?!]*?\\b(?:to|for)\\s+' + name + stop, 'iu').exec(t)?.[1]
    // "email Art about ..." (email as the verb)
    || new RegExp('\\be-?mail\\s+(?!me\\b|to\\b|for\\b)' + name + stop, 'iu').exec(t)?.[1];
  const body = /\b(?:saying|that says|about|regarding|asking (?:him|her|them)?\s*(?:to|if|whether)?|telling (?:him|her|them)?\s*(?:that|to)?|tell (?:him|her|them)?\s*(?:that|to)?)\s+(.+)$/i.exec(t)?.[1];
  return { ...(address ? { address } : {}), ...(after ? { name: cleanName(after) } : {}), ...(body ? { body: body.replace(/[.]+$/, '').trim() } : {}) };
}

export function newEmailTask(now, text) {
  const { address, name, body } = emailFields(text);
  return { action: 'draft_email', recipient: name || '', address: address || '', body: body || '', awaiting: null, updatedAt: now, ownerless: true };
}
// "a2zcs.net", "at a2zcs dot net": the company half of an address, without the name before the at sign.
export function domainOnly(text) {
  const t = String(text || '').trim().replace(/[.!?\s]+$/, '').replace(/\s+dot\s+/gi, '.').replace(/^(?:it'?s\s+|it is\s+)?(?:at\s+|@\s*)?/i, '');
  return /^(?:[a-z\d-]+\.)+[a-z]{2,24}$/i.test(t) ? t.toLowerCase() : '';
}
// "art dot junior", "A R T": what goes before the at sign.
const localPart = text => {
  const t = String(text || '').trim().replace(/[.!?\s]+$/, '').replace(/^(?:it'?s|it is|that'?s|just)\s+/i, '').replace(/\s+at$/i, '')
    .replace(/\s+(?:dot|period)\s+/gi, '.').replace(/\s+(?:underscore)\s+/gi, '_').replace(/\s+(?:dash|hyphen)\s+/gi, '-').replace(/\s+/g, '').toLowerCase();
  return /^[a-z\d](?:[\w.+-]{0,62}[a-z\d])?$/.test(t) ? t : '';
};
// "Art Junior at A to Z" names a person and their company. Only the person is matched to a contact.
export const personOf = value => String(value || '').replace(/\s+(?:at|from|over at|with)\s+.+$/i, '').trim();
const DICTATED = /^(?:and\s+)?(?:saying|say|tell (?:him|her|them)(?: that)?|it should say|the message is|message:|make it say)\s+(.+)$/is;

// What Jose still needs, in the order a person would ask.
function nextAsk(task, { drafting }) {
  if (!task.recipient && !task.address) return { awaiting: 'recipient', say: 'Who is the email to?' };
  if (!task.address && task.domain) return { awaiting: 'address', say: 'I got ' + task.domain + '. What goes before the at sign' + (task.recipient ? ' for ' + task.recipient : '') + '?' };
  if (!task.address) return { awaiting: 'address', say: task.recipient ? "I don't have an email address for " + task.recipient + '. What address should I use?' : 'What address should I use?' };
  if (!task.body) return { awaiting: 'body', say: 'What should it say?' };
  return { awaiting: 'confirm', say: null, drafting };
}

function askAgain(task, heard, n) {
  const said = !heard ? '' : 'I heard "' + heard.replace(/[.!?\s]+$/, '').slice(0, 80) + '". ';
  const out = n % 2 ? ' Or say cancel.' : ' You can also type it, or say cancel.';
  if (task.awaiting === 'recipient') return said + 'I still need the name or email address of the person it goes to.' + out;
  if (task.awaiting === 'address' && task.domain) return said + 'I still need the part before @' + task.domain + '.' + out;
  if (task.awaiting === 'address') return said + 'I still need the full address' + (task.recipient ? ' for ' + task.recipient : '') + ', like name at company dot com.' + out;
  return said + 'I still need the words for the message.' + out;
}

// One turn of the email task. contacts: [{ name, email }] the caller is allowed to use. Returns { answer, task, save? }.
// save: the exact draft to write after "confirm". Nothing is written here and nothing is ever sent.
export function emailTurn(text, task, { now = Date.now(), contacts = [], userKey = '', canDraft = true } = {}) {
  const t = stripFiller(text);
  let next = { ...task, updatedAt: now };
  const ask = () => nextAsk(next, {});
  const resolveRecipient = spoken => {
    const found = matchContacts(spoken, contacts);
    if (found.exact.length === 1) { next.recipient = found.exact[0].name; next.address = found.exact[0].email || ''; next.candidates = null; next.guess = null; return null; }
    if (found.exact.length > 1) { next.candidates = found.exact.slice(0, 3).map(c => c.name); next.awaiting = 'pick'; return 'I have ' + found.exact.slice(0, 3).map(c => c.name).join(' and ') + '. Which one?'; }
    if (found.near.length === 1) { next.guess = found.near[0]; next.recipient = spoken; next.awaiting = 'guess'; return 'Did you mean ' + found.near[0].name + '?'; }
    if (found.near.length > 1) { next.candidates = found.near.slice(0, 3).map(c => c.name); next.awaiting = 'pick'; return 'I heard ' + spoken + '. Is that ' + next.candidates.join(' or ') + '?'; }
    if (nameKey(next.recipient) !== nameKey(spoken)) next.domain = '';
    next.recipient = spoken;
    next.address = '';
    return null;
  };
  const finish = said => {
    if (said) return { answer: said, task: next };
    const need = ask();
    if (need.say) {
      next.awaiting = need.awaiting;
      // The same question is never asked twice in the same words. The second time Jose says what he heard and what is missing.
      const repeats = next.asked?.say === need.say ? next.asked.n + 1 : 0;
      next.asked = { say: need.say, n: repeats };
      // New words for the message are progress, so they are acknowledged and do not count as a repeated question.
      if (repeats && next.body !== task.body) { next.asked.n = 0; return { answer: 'Got the message. ' + askAgain(next, '', 1), task: next }; }
      return { answer: repeats ? askAgain(next, t, repeats) : need.say, task: next, ...(repeats ? { repeated: need.awaiting } : {}) };
    }
    next.asked = null;
    if (!canDraft) return { answer: "I can't save email drafts from here, so I didn't write anything.", task: null };
    const draft = { to: next.address, subject: next.subject || '', body: next.body };
    next.awaiting = 'confirm';
    next.pending = { hash: draftHash(draft), draft, owner: userKey, expires: now + EMAIL_PENDING_MS, id: next.pending?.id || randomUUID() };
    return { answer: "I'll save a draft to " + (next.recipient || next.address) + ' (' + next.address + '): ' + next.body.replace(/[.\s]+$/, '') + ". It stays in Drafts. I won't send it. Say confirm, or cancel.", task: next, save: next.pending };
  };

  if (/^(?:cancel|never ?mind|forget it|stop|no thanks?)[.!\s]*$/i.test(t)) return { answer: "Okay, I dropped the email. Nothing was saved.", task: null };
  if (next.awaiting === 'confirm') {
    const yes = /^(?:(?:ok(?:ay)?|yeah|yes|yep|yup|sure|please)[,\s]+)*(?:confirm(?:ed)?|do it|go ahead|looks good|sounds good|save it|approved?|yes|yeah|yep|yup)[\s.!]*$/i.test(t);
    if (yes) {
      const pending = next.pending;
      if (!pending || pending.expires <= now) return { answer: 'That draft timed out. Tell me what to write and I will set it up again.', task: { ...next, awaiting: 'body', pending: null } };
      if (pending.owner !== userKey) return { answer: "That draft belongs to another sign-in, so I didn't save it.", task: null };
      if (pending.hash !== draftHash(pending.draft)) return { answer: "The draft changed, so I didn't save it. Say it again.", task: { ...next, awaiting: 'body', pending: null } };
      return { answer: '', task: next, confirmed: pending };
    }
    // Anything else edits the held draft: a new recipient, a correction, or new wording.
    next.pending = null;
  }

  if (continuesDraft(t)) return finish(null);
  const waitingForAddress = next.awaiting === 'address' && !next.address;
  // Dictated words are kept even when Jose asked for something else first.
  const dictated = next.awaiting !== 'confirm' && next.awaiting !== 'body' && !isEmailDraftStart(t) && !EMAIL.test(t) ? DICTATED.exec(t)?.[1]?.trim() : '';
  if (dictated) { next.body = dictated; return finish(null); }
  // Half an address: keep the company part and ask only for the rest.
  // Once the company half is known, "art dot junior" is the other half. A second company needs its "at".
  const domain = next.awaiting !== 'pick' && next.awaiting !== 'guess' && !(waitingForAddress && next.domain && !/^(?:at\s|@)/i.test(t)) ? domainOnly(t) : '';
  if (domain) {
    if (next.address.endsWith('@' + domain)) return finish(null);
    next.domain = domain; next.address = '';
    return finish(null);
  }
  // "Art Junior at a2zcs.net": a name and a company. Reading it as junior@a2zcs.net would address the wrong person.
  const named = /^(?:(?:to|for)\s+)?([\p{L}][\p{L}.'-]*(?:\s+[\p{L}][\p{L}.'-]*){1,3})\s+at\s+(.+)$/iu.exec(t);
  const namedDomain = named && !/\b(?:is|email|mail|address|dot|use|it'?s)\b/i.test(named[1]) ? domainOnly(named[2]) : '';
  if (namedDomain) {
    next.address = '';
    const said = resolveRecipient(cleanName(named[1]));
    if (!next.address) next.domain = namedDomain;
    return finish(said);
  }
  if (waitingForAddress && next.domain && !/^(?:to|for|send it to)\s/i.test(t) && !isEmailDraftStart(t)) {
    const local = localPart(t);
    if (local && nameTokens(t).length <= 8 && !/^(?:yes|no|ok|okay|sure|what|why|huh|i don'?t know)$/i.test(t.replace(/[.!?]+$/, ''))) {
      next.address = local + '@' + next.domain; next.spokenAddress = true;
      return finish(null);
    }
  }

  const addressSpoken = EMAIL.exec(t.replace(/\s+at\s+/gi, '@').replace(/\s+dot\s+/gi, '.').replace(/\s+/g, ' ').replace(/(\S)\s+@\s+(\S)/g, '$1@$2'))?.[0];
  if (next.awaiting === 'pick' && next.candidates?.length) {
    const number = /^(?:option |number )?([1-3])[.!?]*$/i.exec(t)?.[1];
    const named = next.candidates.find(name => matchContacts(t.replace(/[.!?]+$/, ''), [{ name }]).exact.length);
    const choice = number ? next.candidates[Number(number) - 1] : named;
    if (!choice) return { answer: 'Which one: ' + next.candidates.join(' or ') + '?', task: next };
    return finish(resolveRecipient(choice));
  }
  if (next.awaiting === 'guess' && next.guess) {
    if (/^(?:yes|yeah|yep|yup|right|correct|that'?s (?:right|him|her)|exactly)[.!\s]*$/i.test(t)) {
      next.recipient = next.guess.name; next.address = next.guess.email || ''; next.guess = null; return finish(null);
    }
    if (/^(?:no|nope|nah|not (?:him|her|that one))[.!\s]*$/i.test(t)) { next.guess = null; next.recipient = ''; next.awaiting = 'recipient'; return { answer: 'Okay. Who is the email to?', task: next }; }
    // Neither yes nor no: the caller said the name again, so take it as the recipient.
    next.guess = null; next.awaiting = 'recipient';
  }
  if (addressSpoken) {
    next.address = addressSpoken.toLowerCase();
    next.spokenAddress = true;
    if (!next.recipient) next.recipient = addressSpoken;
    return finish(null);
  }
  const opened = isEmailDraftStart(t);
  const fields = opened ? emailFields(t) : {};
  // "to Art Jr." is the recipient. A bare "Art Junior." is the recipient, or a correction to a name that was misheard.
  const toPhrase = /^(?:to|for|send it to|address it to|it'?s to|it is to|make it to|it'?s for)\s+(.+)$/i.exec(t)?.[1];
  const looksLikeName = /^(?:no[,.\s]+|i mean\s+|actually\s+|it'?s\s+|it is\s+|not [^,]+,\s*)?([\p{L}][\p{L}.' -]{1,40})[.!?]*$/iu.exec(t);
  const bareName = looksLikeName && nameTokens(looksLikeName[1]).length <= 4 && !isNewRequest(t) && !/^(?:yes|no|ok|okay|sure|thanks?|cancel|confirm)$/i.test(t.replace(/[.!?]+$/, ''))
    ? cleanName(looksLikeName[1].replace(/^(?:no|i mean|actually|it'?s|it is)\s+/i, '')) : '';
  const correcting = Boolean(next.recipient) && /^(?:no[,.\s]|i mean\b|actually\b|not\b)/i.test(t);
  if (opened) {
    next.body = fields.body || next.body || '';
    if (fields.name || fields.address) { next.recipient = ''; next.address = fields.address || ''; return finish(fields.name ? resolveRecipient(fields.name) : null); }
    return finish(null);
  }
  if (toPhrase && (next.awaiting === 'recipient' || next.awaiting === 'address' || next.recipient || !next.recipient)) {
    next.address = '';
    return finish(resolveRecipient(cleanName(personOf(toPhrase))));
  }
  if (bareName && (next.awaiting === 'recipient' || correcting || (next.recipient && matchContacts(bareName, [{ name: next.recipient }]).near.length))) {
    next.address = '';
    return finish(resolveRecipient(cleanName(personOf(bareName))));
  }
  if (next.awaiting === 'body' || next.awaiting === 'confirm' || (!next.body && next.recipient && next.address)) {
    const body = /^(?:tell (?:him|her|them)\s+|say\s+|write\s+|it should say\s+|saying\s+|the message is\s+|message[: ]+)?(.+)$/is.exec(t)?.[1]?.trim();
    if (body) { next.body = body; return finish(null); }
  }
  return finish(null);
}
