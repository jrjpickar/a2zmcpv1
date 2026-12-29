// Jose: change orders, proposals and GHL texts, for voice and the Jose chat.
//
// Jose runs the Desk on Demo jobs and change orders up to the document step: draft a CO
// (no change given saves TBD), describe a CO, start the estimate, fill the Google cost sheet,
// generate the proposal or CO, and the pre-send stage moves. Sending is refused here and in the
// Desk (jarvis-desk-actions.js, ghl-job.js jarvisDesk).
//
// Intents are matched with fixed patterns. A model is used only to pull the job, the change and the
// contact out of the sentence (extract), and its output is checked here. Writes always go through
// the Desk preview first. The operator hears or reads the preview, then says "confirm" (or "cancel")
// within 5 minutes. The confirm reuses the stored hash and idempotency key, so a retried confirm
// cannot create a second change order.
//
// Text messages are untrusted data: they are read back, never followed.
import { randomUUID } from 'node:crypto';
import { createOpportunity, deskAction } from './estimating-actions.mjs';
import { findJobs, readTexts } from './edge.mjs';
import { applyBidTalk, bidArgs, bidPrice, bidReadback, BID_CANCEL, BID_MS, BID_SAVE, inBidMode, isBidStart, isBidTalk, lineText, openingWork, YES } from './jose-bid.mjs';

import { AI_MS, aiNotes, aiOpen, aiReadback, checksAi, isAiAsk, isAiCheck, isAiTalk, isAiUse, splitLead } from './jose-ai.mjs';

export const PENDING_MS = 5 * 60000;
const confirmWords = /^\s*(?:yes|yeah|yep|confirm(?:ed)?|do it|go ahead|create it|start it|approved?)\b/i;
const cancelWords = /^\s*(?:no|nope|cancel|stop|never ?mind|don'?t)\b/i;
// "Hey Jose, ..." is still addressed to Jose. A greeting must not hide a question or a write from the patterns below.
const greeting = '(?:(?:hey|hi|hello|yo|ok(?:ay)?)[,\\s]+)*';
// Questions about change orders or proposals go to the normal agents, not to a write.
const question = new RegExp('^\\s*' + greeting + '(?:jose[,\\s]+)?(?:how|what|which|when|why|who|did|does|is|are|were|was|show|list|count)\\b', 'i');

export function addressIn(text) {
  const full = /(?<![#\w])\d{1,6}\s+(?:(?!\d+\s)[\p{L}\p{N}.'#-]+\s+){1,9}(?:street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|court|ct|place|pl|highway|hwy|way|parkway|pkwy)\b\.?(?:\s*,\s*[\p{L} .'-]+(?:\s*,\s*[A-Z]{2}\s*\d{5}(?:-\d{4})?)?)?/iu.exec(text);
  return full?.[0].trim() || /^(?:(?:it(?:'s| is)|the address is)\s+)?(\d{1,6}\s+[\p{L}][\p{L}\p{N}.' -]{1,65})[?.!]?$/iu.exec(text)?.[1] || '';
}

// A pick from a numbered list, typed or spoken: "2", "number one", "the first one", "it's for Desk Record number one".
const CHOICE_WORDS = { one: 1, first: 1, '1st': 1, two: 2, second: 2, '2nd': 2, three: 3, third: 3, '3rd': 3, four: 4, fourth: 4, '4th': 4, five: 5, fifth: 5, '5th': 5 };
export function choiceIn(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[‘’]/g, "'").replace(/[.!?,\s]+$/, '');
  const m = /^(?:(?:it'?s|it is|that'?s|i mean|i meant|go with|take|pick|choose|select)\s+)?(?:for\s+)?(?:the\s+)?(?:(?:desk\s+)?(?:record|option|number|choice|result|job)\s+)?(?:no\.?\s*|number\s+|#\s*)?([1-5]|one|two|three|four|five|first|second|third|fourth|fifth|[1-5](?:st|nd|rd|th))(?:\s+one)?$/.exec(t);
  if (!m) return 0;
  return Number(m[1]) || CHOICE_WORDS[m[1]] || 0;
}

// "the one we were just talking about", "that job", "the same one": the job already in focus, never a name to search for.
export const isReferent = text => /^(?:(?:and|so|ok(?:ay)?|well|um)[,\s]+)*(?:(?:the|that|this)\s+(?:one|job|bid|record|opportunity|change order|co|proposal)(?:\s+(?:we|you|i)\b.*|\s+(?:from|before|above)\b.*|\s+(?:just|right)\b.*)?|(?:the\s+)?same\s+(?:one|job|record)|it|(?:the\s+)?one\s+(?:we|you|i)\b.*|(?:the\s+)?(?:last|previous)\s+one)[.!?\s]*$/i.test(String(text || '').trim());

// New lead: the fields Jose can pull out of a sentence for the Desk's create_opportunity preview.
// Fixed patterns only. The Desk names anything still missing, and the operator hears the read-back before confirming.
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PHONE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const COMPANY = /\b(?:inc|llc|corp|co|company|construction|builders?|building|contracting|contractors?|group|services|enterprises|partners|properties|development|developers?|engineering|industries|holdings|realty|management)\b/i;
export function leadFields(text) {
  const t = String(text || '').replace(/[‘’]/g, "'").trim();
  const out = {};
  // addressIn takes ", City, ST 90016" after a street. It must stop where the next field starts.
  const address = addressIn(t.replace(/[?!]+$/, '')).split(/\s*,\s*(?=[^,]*\b(?:client|customer|contact|gc|general|company|project|job|email|e-?mail|phone|cell|due|rebid|is|was)\b)/i)[0];
  if (address) out.address = clean(address, 250);
  const email = EMAIL.exec(t)?.[0];
  if (email) out.email = clean(email, 160).toLowerCase();
  const rest = t.replace(email || '', ' ').replace(address || '', ' ');
  const phone = PHONE.exec(rest)?.[0];
  if (phone) out.phone = clean(phone, 20);
  const named = /\b(client|customer|contact|gc|general contractor|company)(?:'s name| name)?\s*(?:is|was|:|=)\s*([^,;\n]+?)(?=\s+(?:at|email|e-?mail|phone|cell|number|due|for|with|and|rebid|address|project)\b|[,;\n]|$)/i
    .exec(rest.replace(phone || '', ' ').replace(/[?!]+\s*$/, '').replace(/\.\s*$/, ''));
  if (named) {
    const name = clean(named[2].replace(/\.$/, ''), 120);
    const kind = named[1].toLowerCase();
    const company = kind === 'gc' || kind === 'general contractor' || kind === 'company'
      || (kind !== 'contact' && (COMPANY.test(name) || /[\d&]/.test(name) || name.split(' ').length === 1));
    if (!name) { /* nothing usable */ } else if (company) out.companyName = name;
    else {
      const parts = name.split(' ');
      out.firstName = clean(parts[0], 60);
      if (parts.length > 1) out.lastName = clean(parts.slice(1).join(' '), 60);
    }
  }
  // "with Brayden Stephanson as GC": the person to talk to, unless the words are a company name.
  const role = /\b(?:with|and|use|put)\s+([^,;\n]+?)\s+as\s+(?:the\s+|our\s+)?(?:gc|general contractor|client|customer|contact)\b/i.exec(rest)?.[1];
  if (role && !out.companyName && !out.firstName) {
    const name = clean(role, 120), parts = name.split(' ');
    if (COMPANY.test(name) || parts.length === 1) out.companyName = name;
    else { out.firstName = clean(parts[0], 60); out.lastName = clean(parts.slice(1).join(' '), 60); }
  }
  const works = /\b(?:is|he's|she's|they're|works?)\s+(?:with|for|at)\s+([^,;\n]+?)(?=\s+(?:email|e-?mail|phone|cell|number|due|project|rebid)\b|[,;\n]|$)/i.exec(rest.replace(address || '', ' ').replace(/[?!.]+\s*$/, ''))?.[1];
  if (works && !out.companyName) out.companyName = clean(works, 120);
  const project = /\b(?:project|job)\s+(?:name\s+)?(?:is|called|named|:)\s*([^,;\n]+?)(?=\s+(?:at|for|email|phone|due)\b|[,;\n]|$)/i.exec(rest)?.[1];
  if (project) out.projectName = clean(project.replace(/[?!.]+$/, ''), 120);
  const due = /\bdue\s+(?:on\s+)?(\d{4}-\d{2}-\d{2})\b/i.exec(rest)?.[1];
  if (due) out.dueDate = due;
  if (/\brebid\b/i.test(t)) out.rebid = true;
  return out;
}
// Jose asked who the GC is and the answer is just the name: "Lacy Construction." or "Lacy Construction (951) 454-5917".
// Only while a lead is being taken, so a company name anywhere else is still a search.
const NOT_A_NAME = /\b(?:jobs?|bids?|status|stage|estimates?|proposals?|change|orders?|list|show|find|open|pull|check|draft|create|make|start|awarded|active|dispatch|schedule|thanks?|thank|hello|cancel|never|mind|wait|help|please|yes|yeah|no|ok|okay)\b|\?/i;
export function leadAnswer(text, state) {
  const out = leadFields(text);
  if (!state?.joseLead || out.companyName) return out;
  const rest = String(text || '').replace(EMAIL, ' ').replace(PHONE, ' ').replace(out.address || '', ' ')
    .replace(/^\s*(?:(?:it'?s|it is|they'?re|that'?s|the (?:gc|company)(?: is)?|with|from|for)\s+)+/i, '').replace(/[,;.!\s-]+$/, '').replace(/^[\s,;.-]+/, '');
  const words = rest.split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 6 || /\d{3}/.test(rest) || NOT_A_NAME.test(rest) || out.firstName) return out;
  const person = [state.joseLead.firstName, state.joseLead.lastName].filter(Boolean).join(' ').toLowerCase();
  if (COMPANY.test(rest) || (state.joseNeeds === 'company' && words.length <= 4 && /^\p{Lu}/u.test(rest) && words.every(word => /^[\p{Lu}&]/u.test(word)) && rest.toLowerCase() !== person)) out.companyName = clean(rest, 120);
  return out;
}
const job_ = /\b(?:proposals?|bids?|change[- ]?orders?|c\.?\s?o\.?s?|estimates?|quotes?)\b/i;
// Jesse does not say "Generate CO". He says "make this change order for me". Any of these means: build the document.
// A proposal has no draft step, so any article works. A change order needs "this/that/the" to mean the existing one;
// "a/new/another" or a description of the change still means draft a new one.
const MAKE = 'generate|regenerate|re-generate|build|rebuild|make|remake|put together|pull together|write up|draw up|prepare|prep|produce|whip up|knock out|finish|finalize|create|cut|redo|spin up';
const makeProposal = new RegExp('\\b(?:' + MAKE + ')\\b[^.?!]{0,40}?\\b(?:proposals?|bids?|quotes?)\\b', 'i');
const makeThisCo = new RegExp('\\b(?:' + MAKE + '|do)\\b[^.?!]{0,30}?\\b(?:this|that|the|my|our|its)\\s+(?:\\w+\\s+){0,2}(?:change[- ]?orders?|c\\.?\\s?o\\.?s?)\\b', 'i');
const sendMe = /\bsend\s+(?:it\s+|that\s+|this\s+)?(?:to\s+)?(?:me|us)\b|\bsend\b[^.?!]*\b(?:to|in|into|on)\s+slack\b/i;
const draftMarkers = /\b(?:new|another|extra|additional|add(?:ing|ed)?|because|due to)\b/i;
const notADoc = /\b(?:views?|modules?|cards?|panels?|sql|dashboards?|reports?|charts?|kpis?)\b/i;
const intents = {
  send: text => !question.test(text) && !sendMe.test(text) && /\b(?:send|resend|submit|deliver|mark (?:it |them )?(?:as )?sent|move (?:it )?to (?:proposal |co )?sent)\b/i.test(text) && job_.test(text) &&
    !/\b(?:texts?|sms|e-?mails?|inbox|reply|thread)\b/i.test(text),
  // "create a new lead for 234 Test St". Needs a create verb and the word lead or opportunity, so
  // "start the estimate" and "draft a change order" keep their own intents.
  lead: text => !question.test(text) && /\b(?:create|make|add|open|start|enter|log|book|set up|put in|new)\b/i.test(text) && /\b(?:leads?|opportunit(?:y|ies))\b/i.test(text) &&
    !/\b(?:change[- ]?orders?|c\.?\s?o\.?)\b/i.test(text) && !/\b(?:texts?|sms|e-?mails?|inbox|reply|thread)\b/i.test(text),
  generate: text => !question.test(text) && !notADoc.test(text) && (
    (/\b(?:generate|regenerate|re-generate|build|rebuild)\b/i.test(text) && job_.test(text)) ||
    makeProposal.test(text) || (makeThisCo.test(text) && !draftMarkers.test(text)) ||
    (sendMe.test(text) && job_.test(text))),
  fill: text => !question.test(text) && /\b(?:fill|populate|copy|push|put|update|load)\b/i.test(text) && /\bcost ?sheets?\b/i.test(text),
  describe: text => !question.test(text) && /\b(?:change[- ]?orders?|c\.?\s?o\.?)\b/i.test(text) &&
    (/\b(?:the change (?:is|was)|change was|it'?s for|describe|description|scope (?:is|was)|update the (?:change|scope))\b/i.test(text) ||
      /\b(?:change[- ]?order|c\.?\s?o\.?)\b.*\b(?:is|was)\s+(?:for\s+)?(?:the|a|an|to|\d)\b/i.test(text)) &&
    !/\b(?:draft|create|make|open|new|add|put in)\b/i.test(text),
  stage: text => !question.test(text) && /\b(?:move|mark|set|put|reopen|back to)\b/i.test(text) &&
    /\b(?:contacted|proposal in progress|co in progress|in progress|reopen)\b/i.test(text) && !/\bwork in progress\b/i.test(text),
  texts: text => /\b(?:texts?|sms|text messages?)\b/i.test(text) && !/\be-?mails?\b/i.test(text),
  change: text => !question.test(text) && /\b(?:change[- ]?orders?|c\.?\s?o\.?)\b/i.test(text) &&
    (/\b(?:draft|create|make|start|write|open|new|add|put in|do)\b/i.test(text) || /\b(?:change[- ]?order|c\.?\s?o\.?)\s+(?:on|for|at)\b/i.test(text) ||
      /^\s*(?:no[,.\s]+)?(?:i|we) mean\b/i.test(text)),
  lookup: text => /\b(?:look ?up|pull up|find|check on|where(?:'s| is| are we on)|what(?:'s| is) the (?:stage|status))\b/i.test(text) &&
    /\b\d{2,6}\s+[a-z]/i.test(text) && !/\b(?:e-?mails?|inbox|texts?|sms)\b/i.test(text),
  proposal: text => !question.test(text) && ((/\b(?:proposal|estimate|bid)\b/i.test(text) && /\b(?:start|begin|kick off|work on|open|get going on|run)\b/i.test(text)) ||
    /\b(?:estimate|price)\s+(?:this|that|it|(?:the\s+)?(?:job|project))\b/i.test(text)),
};
const clean = (value, max) => (typeof value === 'string' ? value.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const when = at => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const day = iso => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' }) : iso);

// Jose never makes up scope, quantities or prices. A request to write them gets a question, not a model's guess.
const authorAsk = /\b(?:write|draft|come up with|make up|fill in|type up|put together|you (?:write|do|pick|decide))\b[^.?!]{0,30}\b(?:the |a |some )?(?:scope|scope of work|description|price|pricing|cost breakdown|line items?|numbers?|total)\b|^\s*(?:ok(?:ay)?[,\s]+)?(?:the )?(?:scope|description|price)\s*[.?!]*\s*$|^\s*(?:ok(?:ay)?[,\s]+)?(?:you|jose)\s+(?:write|do|pick|decide|choose)(?:\s+(?:it|that|this))?\s*[.?!]*\s*$/i;
export const isAuthorAsk = text => !question.test(text) && authorAsk.test(String(text || ''));
const AUTHOR_HELD = "I won't make up the scope or the price. Tell me what changed, like: the change is remove two interior walls. Or want the scope TBD for now? Say confirm to save it as TBD.";
const AUTHOR_NONE = "I won't make up the scope or the price, and I don't have a change order open. Tell me the job address and what changed. If the change isn't clear yet, I can save the scope as TBD.";

export const WRITE_INTENTS = ['bid', 'ai', 'send', 'generate', 'fill', 'describe', 'stage', 'proposal', 'change', 'lead'];

export function detectIntent(text) {
  if (intents.send(text)) return 'send';
  if (intents.lead(text)) return 'lead';
  if (isAiAsk(text) || isAiCheck(text)) return 'ai';
  if (intents.generate(text)) return 'generate';
  if (isBidStart(text)) return 'bid';
  if (intents.fill(text)) return 'fill';
  if (intents.describe(text)) return 'describe';
  if (intents.stage(text)) return 'stage';
  // "start the estimate on change order 1" starts an estimate, it does not draft a new change order.
  if (intents.proposal(text)) return 'proposal';
  if (intents.change(text)) return 'change';
  if (intents.texts(text)) return 'texts';
  if (intents.lookup(text)) return 'lookup';
  return null;
}

// A short follow-up ("just create the opportunity, don't write it yet") keeps the last write intent
// from the same thread for 10 minutes.
const followUpWords = /^\s*(?:(?:ok(?:ay)?|yes|yeah|no|just|then|please|go ahead and|can you|could you|now|alright|all right|so|i (?:want|need|would like) you to|i'd like you to|let'?s)[,\s]+)*(?:create|make|open|draft|start|do|generate|build|fill|run)\b|\bdon'?t (?:write|price|generate|fill|describe)\b/i;
export const FOLLOW_MS = 10 * 60000;
export function followUpIntent(text, state, now = Date.now()) {
  if (isBidTalk(text, state, now)) return 'bid';
  if (isAiTalk(text, state, now)) return 'ai';
  if (!state?.joseIntent || !WRITE_INTENTS.includes(state.joseIntent) || state.joseIntent === 'send') return null;
  if (!(Number(state.joseAt) > now - FOLLOW_MS) || question.test(text)) return null;
  if (state.joseIntent !== 'bid' && followUpWords.test(text)) return state.joseIntent;
  // Jose asked for something it still needs. The answer alone ("234 Test St", "2", "email is a@b.com") continues the same request.
  if (state.joseIntent === 'lead' && state.joseLead && !cancelWords.test(text) && Object.keys(leadAnswer(text, state)).length) return 'lead';
  if (state.joseNeedsJob && !cancelWords.test(text) && (addressIn(text) || (state.choices?.length && choiceIn(text)))) return state.joseIntent;
  return null;
}
// Intents that act on one existing job, so a job in focus carries over when the message names none.
const FOCUS_INTENTS = ['bid', 'ai', 'change', 'describe', 'fill', 'generate', 'proposal', 'stage'];
const stageTarget = text => /\bcontacted\b/i.test(text) ? 'contacted'
  : /\b(?:co|change[- ]?order)\b/i.test(text) && /\bin progress\b/i.test(text) ? 'in_progress'
  : /\b(?:proposal in progress|reopen|back to (?:in progress|proposal))\b/i.test(text) ? 'proposal_in_progress'
  : /\bin progress\b/i.test(text) ? 'in_progress_any' : '';

export const EXTRACT_INSTRUCTION = 'Extract fields from one operator request to an A2Z demolition job assistant. Return JSON only: ' +
  '{"job": "the job address or job name as spoken, or empty", "change": "what changed in the field for a change order, in plain words, or empty", ' +
  '"contact": "the person name or phone number whose texts are wanted, or empty"}. Copy words from the request. Do not invent anything.';

// Fallback when no model is available: "... on|for|at <job> for|to|: <change>".
export function regexExtract(text) {
  const t = text.trim().replace(/[?.!]+$/, '');
  const both = /\b(?:on|at)\s+(?:the\s+)?(.+?)(?:\s+(?:job|project))?\s+(?:for|because|to)\s+(.+)$/i.exec(t);
  const job = both?.[1] || /\b(?:on|for|at)\s+(?:the\s+)?(.+?)(?:\s+(?:job|project))?$/i.exec(t)?.[1] || '';
  const contact = /\b(?:from|with)\s+(.+)$/i.exec(t)?.[1] || '';
  return { job, change: both?.[2] || '', contact };
}

// "the change on CO 1 for 123 Main is the extra back wall" -> job "123 Main", change "the extra back wall".
export function describeExtract(text) {
  const t = text.trim().replace(/[?.!]+$/, '');
  const m = /^(.*?)\s+(?:is|was)\s+(?:for\s+)?(.+)$/i.exec(t);
  if (!m) return regexExtract(text);
  const job = /^.*\b(?:for|on|at)\s+(?:the\s+)?((?:\d{1,6}\s+)?.+?)(?:\s+(?:job|project))?$/i.exec(m[1].replace(/\b(?:change[- ]?order|c\.?\s?o\.?)\s*#?\d*\b/gi, ' ').replace(/\s+/g, ' '))?.[1] || '';
  return { job: job.trim(), change: m[2], contact: '' };
}

// The model only earns its latency where wording is open: the change on a change order and the contact on a text.
// The job is an address or "job ID" the Desk resolves itself, and the stage, cost sheet and proposal requests carry nothing else.
const NO_MODEL = new Set(['bid', 'ai', 'proposal', 'fill', 'generate', 'stage']);
async function fields(text, extract, intent) {
  let out = null;
  if (extract && !NO_MODEL.has(intent)) { try { out = await extract(text); } catch { out = null; } }
  if (!out || typeof out !== 'object') out = intent === 'describe' ? describeExtract(text) : regexExtract(text);
  return { job: clean(out.job, 120), change: clean(out.change, 2000), contact: clean(out.contact, 120) };
}

function pick(jobs) {
  if (!jobs.length) return { none: true };
  if (jobs.length === 1 || jobs[0].score > jobs[1].score) return { job: jobs[0] };
  return { choices: jobs.slice(0, 3).map(job => job.name) };
}

const PIPELINES = { demo: 'Demo', labor: 'Labor', containers: 'Containers', change_orders: 'Change Orders' };
const pipelineOf = job => job.pipelineName || PIPELINES[job.pipeline] || 'unknown pipeline';
const describe = job => job.name + ', ' + pipelineOf(job) + (job.stage ? ', ' + job.stage : '') + (job.status === 'won' ? ' (won)' : job.status === 'lost' ? ' (lost)' : '');

const usd = n => '$' + Math.round(Number(n) || 0).toLocaleString('en-US');
function readback(preview, args, voice = false) {
  if (voice) {
    // Spoken: the facts that matter, nothing to scroll back to.
    if (preview.action === 'generate_proposal') {
      const blanks = (preview.missing || []).map(name => String(name).replace(/_/g, ' '));
      return 'Ready to generate ' + (preview.isChangeOrder ? 'the CO' : 'the proposal') + ' for ' + preview.jobName + ', ' + usd(preview.total) + (preview.priceSet ? ' at your price' : '') + '. It posts in Slack for review.' +
        (blanks.length ? " It's missing " + blanks.join(' and ') + '.' : '') + ' Say confirm, or cancel.';
    }
    if (preview.action === 'fill_cost_sheet') return 'Ready to fill the cost sheet for ' + preview.jobName + ', bid ' + usd(preview.bid) + '. Say confirm, or cancel.';
    if (preview.action === 'start_proposal') return 'Ready to start the estimate for ' + preview.jobName + '. Say confirm, or cancel.';
    if (preview.action === 'draft_change_order') {
      const tbd = !args.description || /^tbd$/i.test(args.description);
      return "I'll draft " + preview.coName + '. ' + (tbd ? "You haven't told me what changed. Want the scope TBD for now? Say confirm to save it as TBD, or tell me the change." : 'The change is: ' + args.description + '. Say confirm, or cancel.');
    }
  }
  if (preview.action === 'draft_change_order') {
    const tbd = !args.description || /^tbd$/i.test(args.description);
    return "Okay, I'll draft " + preview.coName + ', due ' + day(preview.dueDate) + '. ' +
      (tbd ? "You haven't told me what changed. Want the scope TBD for now? I'll save it as TBD and you can add it before generating, or tell me the change." : 'The change is: ' + args.description + '.') +
      " Nothing goes to the GC. Say confirm and I'll create it, or cancel.";
  }
  if (preview.action === 'describe_change_order') {
    return "Okay, I'll set the change on " + preview.jobName + ' to: ' + args.description + (preview.previous ? " (it was: " + preview.previous + ')' : '') + '. Say confirm, or cancel.';
  }
  if (preview.action === 'fill_cost_sheet') {
    return "I can fill the cost sheet for " + preview.jobName + ' from the Auto Estimate: ' + preview.lines + ' line' + (preview.lines === 1 ? '' : 's') + ', bid ' + usd(preview.bid) +
      ". Make will write over the Job Costing input rows and markup. Say confirm and I'll do it, or cancel.";
  }
  if (preview.action === 'generate_proposal') {
    // What the Desk does on confirm: writes the proposal fields, moves the job to Generate Proposal (a CO to Generate CO),
    // and posts the Make webhook. Make builds the .docx and posts it in Slack for review. Nothing goes to the GC from here.
    const what = preview.isChangeOrder ? 'the CO document' : 'the proposal';
    const from = preview.source === 'draft' ? 'the saved proposal draft' : preview.source === 'auto estimate' ? 'the Auto Estimate' : 'the ' + preview.source;
    const blanks = (preview.missing || []).map(name => String(name).replace(/_/g, ' '));
    return "I'm ready to generate " + what + ' for ' + preview.jobName + ' (' + (preview.stage || 'unknown stage') + '), ' + usd(preview.total) +
      (preview.priceSet ? ' (your price' + (preview.previousTotal ? ', was ' + usd(preview.previousTotal) : '') + ')' : '') + ' from ' + from +
      (preview.estimateNumber ? ', estimate ' + preview.estimateNumber : '') + ". It'll move to " + preview.target + ', then Make builds the document and posts it in Slack for review.' +
      (preview.revision ? " It's already been generated, so this makes a fresh revision." : '') +
      (blanks.length ? " Heads up, it's missing " + blanks.join(' and ') + ', so ' + (blanks.length === 1 ? 'that' : 'those') + " will be blank in the document." : '') +
      " I won't send anything to the GC. Say confirm, or cancel.";
  }
  if (preview.action === 'move_stage') {
    return "I'll move " + preview.jobName + ' from ' + (preview.stage || 'unknown stage') + ' to ' + preview.target + '. Say confirm, or cancel.';
  }
  const move = preview.isChangeOrder ? " and move it to CO in Progress" : ' and move it to the job cost stage';
  return "I'll start the estimate for " + preview.jobName + ' (' + (preview.stage || 'unknown stage') + '). That sends the job cost webhook' +
    (preview.movesStage ? move : ' and keeps its stage') + ". Say confirm and I'll start it, or cancel.";
}

async function previewAction(action, args, ctx) {
  const { status, data } = await deskAction({ action, dryRun: true, args, actor: ctx.actor }, ctx);
  if (status === 422) return { answer: 'I need a little more first: ' + (data.missing_fields || []).map(name => String(name).replace(/_/g, ' ')).join(', ') + ". Tell me and I'll try again.", pending: null };
  if (status !== 200 || !data.preview) return { answer: data.error || "I couldn't get a preview from the Desk, so I didn't create anything.", pending: null };
  const preview = data.preview;
  if (!preview.canConfirm) return { ...(/No proposal yet/i.test(preview.error || '') && !preview.isChangeOrder ? { noProposal: true } : {}), answer: (preview.error || "The Desk won't allow that.") + (/No proposal yet/i.test(preview.error || '') ? ' I can start the estimate for you, just say so.' : '') + " I didn't create anything.", pending: null };
  return {
    answer: readback(preview, args, ctx.voice),
    pending: { action, args, hash: preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS },
  };
}

// New lead. Same Desk preview and confirm contract as the dashboard booking form (create_opportunity):
// the preview carries a hash, the confirm replays it with the idempotency key, and a changed Desk answers 409.
const LEAD_LABELS = { new_opportunity: 'a new opportunity', multiple_gcs: 'another GC on a job that is already bidding (Multiple GCs Bidding)' };
const rowText = row => [row.companyName || row.email, row.name, row.stage, row.status].filter(Boolean).join(', ');
const contactOf = args => [[args.firstName, args.lastName].filter(Boolean).join(' '), args.companyName, args.email, args.phone].filter(Boolean).join(', ');
function leadReadback(preview, args) {
  const who = contactOf(args);
  return "Got it. I'll create " + (LEAD_LABELS[preview.outcome] || 'a new opportunity') + ' for ' + args.address + (who ? ' (' + who + ')' : '') +
    (typeof preview.stage === 'string' && preview.stage ? ' at ' + preview.stage : '') + (args.rebid ? ', marked as a rebid' : '') +
    ". Nothing goes to the GC. Say confirm and I'll create it, or cancel.";
}
// The Desk names fields by key. Say what the caller needs to give, in words.
const FIELD_WORDS = [[/company\s*name.*email|company or email/i, "the GC's company or email"], [/contact\s?id.*phone|phone.*email/i, 'a phone number or email for the contact'],
  [/us phone/i, 'a US phone number for the new GC'], [/address/i, 'the job address']];
const fieldWord = name => FIELD_WORDS.find(([pattern]) => pattern.test(String(name)))?.[1] || String(name).replace(/_/g, ' ');
const joinWords = list => list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list.at(-1);
// After a step that leads to the document, "ok now make it" means generate that same record, not draft another one.
const nextIsGenerate = (ctx, jobId, price) => (jobId ? { joseIntent: 'generate', joseAt: ctx.now(), jobId, ...(price ? { josePrice: price } : {}) } : undefined);
const leadState = (ctx, args, needs) => ({ joseIntent: 'lead', joseAt: ctx.now(), ...(args ? { joseLead: args } : {}), ...(needs ? { joseNeeds: needs } : {}) });

async function previewLead(args, ctx) {
  const { status, data } = await createOpportunity({ dryRun: true, args, actor: ctx.actor }, ctx);
  const preview = data?.preview;
  const missingFields = data?.missing_fields || preview?.missing_fields;
  if (missingFields?.length) {
    return { answer: 'Almost there. I still need ' + joinWords([...new Set(missingFields.map(fieldWord))]) + ". Tell me and I'll check again. I haven't created anything yet.",
      pending: null, state: leadState(ctx, args, missingFields.some(name => /company/i.test(String(name))) ? 'company' : '') };
  }
  if (!preview) {
    // Nothing usable came back. Keep what was heard so the next message can retry or add to it.
    return { answer: (data?.error || "I couldn't get a preview from the Desk.") + " I didn't create anything.", pending: null, state: leadState(ctx, status >= 500 ? args : null) };
  }
  if (!preview.canConfirm) {
    if (preview.rebidRequired && !args.rebid) {
      const found = [preview.existing, ...(preview.closedMatches || [])].filter(Boolean).slice(0, 3).map(rowText).filter(Boolean);
      return { answer: 'Heads up, the Desk already has a closed opportunity at ' + args.address + (found.length ? ': ' + found.join('; ') : '') + ". If this is a rebid, just say rebid and I'll check again. I haven't created anything.",
        pending: null, state: leadState(ctx, args) };
    }
    const found = [preview.existing].filter(Boolean).map(rowText).filter(Boolean);
    return { answer: (preview.error || (preview.outcome === 'duplicate' ? 'The Desk already has this one' + (found.length ? ': ' + found[0] : '') + '.' : "The Desk won't allow that.")) + " I didn't create anything.",
      pending: null, state: leadState(ctx, null) };
  }
  return { answer: leadReadback(preview, args), state: leadState(ctx, args),
    pending: { action: 'create_opportunity', args, hash: preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS } };
}

async function confirmLead(pending, ctx) {
  const { status, data } = await createOpportunity({ dryRun: false, args: pending.args, hash: pending.hash, idempotencyKey: pending.idempotencyKey, actor: ctx.actor }, ctx);
  if (status === 200 && data.opportunityId && !data.pending) {
    if (pending.aiNext) {
      const started = await startAi({ jobId: data.opportunityId, jobName: pending.args.address, notes: pending.aiNext.notes }, ctx);
      return { ...started, answer: 'Done. I created the opportunity for ' + pending.args.address + '. ' + started.answer };
    }
    // The new job stays in focus, so the next words can go straight into its bid.
    return { answer: 'Done. I created the opportunity for ' + pending.args.address + '. Want to write the bid now? Just tell me the scope, like: demolish exterior wall, 8 feet tall. Or say have the AI write it.', pending: null,
      state: { joseIntent: 'bid', joseAt: ctx.now(), jobId: data.opportunityId, joseBid: { jobId: data.opportunityId, jobName: pending.args.address, lines: [] } } };
  }
  if (status === 200 || status === 202) {
    return { answer: (data.pending || !data.opportunityId ? 'The Desk accepted the booking for ' + pending.args.address + ". Its opportunity ID is still pending, so check the Desk in a minute."
      : 'Done. I created the opportunity for ' + pending.args.address + '.') + ' You can open the Desk to price it.', pending: null, state: leadState(ctx, null) };
  }
  if (status === 409 && data?.preview?.canConfirm) {
    return { answer: 'Heads up, the Desk changed since the preview. ' + leadReadback(data.preview, pending.args), state: leadState(ctx, pending.args),
      pending: { ...pending, hash: data.preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS } };
  }
  if (status >= 500) return { answer: "I couldn't verify the outcome, so please check the Desk for " + pending.args.address + ' before trying again.', pending: null, state: leadState(ctx, null) };
  return { answer: (data?.error || data?.preview?.error || "The Desk didn't finish that.") + " I didn't create anything.", pending: null, state: leadState(ctx, null) };
}

// ---------- writing the bid ----------
// The operator talks, Jose keeps the bid and reads it back, and one "save it" writes it into the job's PDF proposal draft in the Desk.
// Each turn is a Desk preview, so what is read back is what will be saved. The scope is the operator's words (jose-bid.mjs).
const bidState = (ctx, bid) => ({ joseIntent: 'bid', joseAt: ctx.now(), jobId: bid.jobId, joseBid: bid });
const bidHeld = bid => 'I still have it: ' + bid.lines.map(lineText).join('. ') + '.';
const NO_SCOPE = "What's in the scope? Say it in your words, like: demolish exterior wall, 8 feet tall, 136 feet long. Or say have the AI write it.";
async function previewBid(bid, ctx, note = '') {
  const args = bidArgs(bid), state = bidState(ctx, bid);
  if (!args) return { answer: (note ? note + ' ' : '') + 'The bid is empty. ' + NO_SCOPE, pending: null, state };
  const { status, data } = await deskAction({ action: 'write_bid', dryRun: true, args, actor: ctx.actor }, ctx);
  const preview = data?.preview;
  if (!preview) {
    const why = status === 400 && /unsupported|invalid desk action/i.test(data?.error || '') ? 'The Desk does not take bids from me yet. It needs its update first.' : data?.error || "I couldn't reach the Desk.";
    return { answer: why + ' Nothing was saved. ' + (bid.lines.length ? bidHeld(bid) + ' Say save it to try again.' : ''), pending: null, state };
  }
  if (!preview.canConfirm) return { answer: (preview.error || "The Desk won't allow that.") + ' Nothing was saved.', pending: null, state: { view: 'status', jobId: bid.jobId } };
  const named = { ...bid, jobName: preview.jobName || bid.jobName };
  return { answer: bidReadback(named, { preview, voice: ctx.voice, note }), state: bidState(ctx, named),
    pending: { action: 'write_bid', args, bid: named, hash: preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + BID_MS } };
}
async function saveBid(pending, ctx) {
  const { status, data } = await deskAction({ action: 'write_bid', dryRun: false, args: pending.args, hash: pending.hash, idempotencyKey: pending.idempotencyKey, actor: ctx.actor }, ctx);
  const bid = pending.bid;
  if (status === 200) {
    const saved = { ...bid, title: data.title || bid.title, saved: bid.lines.map(lineText), ask: null, dirty: false };
    return { answer: 'Saved. The bid for ' + (data.jobName || bid.jobName) + ' is in the Desk' + (data.price ? ' at ' + data.price : '') + '. ' +
      (data.missingPrice ? "It still needs a price. Tell me one and I'll add it." : 'Open its Proposal tab, check it and press Generate PDF.') + ' Nothing went to the GC.', pending: null, state: bidState(ctx, saved) };
  }
  if (status === 409 && data?.preview?.canConfirm) {
    return { answer: bidReadback(bid, { preview: data.preview, voice: ctx.voice, note: 'Someone changed this bid in the Desk, so nothing was saved yet.' }), state: bidState(ctx, bid),
      pending: { ...pending, hash: data.preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + BID_MS } };
  }
  if (status >= 500) return { answer: "I couldn't verify that it saved. Check the job's Proposal tab in the Desk before trying again.", pending: null, state: bidState(ctx, bid) };
  return { answer: (data?.error || data?.preview?.error || "The Desk didn't finish that.") + ' Nothing was saved.', pending: null, state: bidState(ctx, bid) };
}
// One turn inside a bid. null when the words are not about it.
async function bidTurn(text, live, ctx) {
  const held = live?.action === 'write_bid' ? live : null;
  const state = ctx.lastState, open = inBidMode(state, ctx.now());
  const bid = (open && state.joseBid) || held?.bid || (open ? { jobId: state.jobId, lines: [] } : null);
  if (!bid) return null;
  const answering = open && bid.ask && YES.test(text);
  const talk = open && isBidTalk(text, state, ctx.now());
  if (!held && !talk && !(open && BID_CANCEL.test(text))) return null;
  if (!ctx.access?.admin) return { answer: 'I can only write bids for admins.', pending: null };
  if (BID_CANCEL.test(text)) {
    return { answer: held ? "Okay, I dropped that. I didn't save it." : 'Okay.', pending: null, state: { view: 'status', jobId: bid.jobId } };
  }
  if (BID_SAVE.test(text) && !answering) {
    if (held) return saveBid(held, ctx);
    if (!bid.lines.length) return { answer: NO_SCOPE, pending: live, state: bidState(ctx, bid) };
    return bid.dirty ? previewBid(bid, ctx) : { answer: 'That bid is already saved. Tell me what to change, or open it in the Desk.', pending: live, state: bidState(ctx, bid) };
  }
  if (!talk) return null;
  // Another preview is waiting for a yes. Do not drop it without saying so.
  if (live && !held) return { answer: 'You still have something waiting for a yes. Say confirm or cancel first, then we go on with the bid.', pending: live, state };
  const next = applyBidTalk(text, bid);
  if (next.read) return { answer: bidReadback(next.bid, { voice: false }), pending: held, state: bidState(ctx, bid) };
  if (!next.changed) return { answer: next.note || (bid.lines.length ? "I didn't catch what to change. " + bidHeld(bid) : NO_SCOPE), pending: held, state: bidState(ctx, bid) };
  return previewBid({ ...next.bid, dirty: true }, ctx, next.note);
}

// ---------- the AI bid ----------
// Gemini writes it in the Desk while the conversation goes on. Starting one changes nothing in the proposal, so it needs no confirm.
// Reading it back also gets the Desk preview, so one "use it" saves the scopes and fills the cost sheet.
const aiState = (ctx, open) => ({ joseIntent: 'ai', joseAt: ctx.now(), jobId: open.jobId, joseAi: open });
const ASK_JOB = 'What is the job? Give me the work and the sizes, like: demo 2,400 square feet of carpet and T-bar ceiling, ground floor.';
const oldDesk = (status, data) => status === 400 && /unsupported|invalid desk action/i.test(data?.error || '');
async function startAi({ jobId, jobName = '', notes = '' }, ctx) {
  if (ctx.localOnly) return { answer: 'The Desk AI bid is unavailable in private mode. No bid was started.',
    pending: null, state: { view: 'status', jobId } };
  const open = { jobId, jobName, notes: notes.slice(0, 4000) };
  const { status, data } = await deskAction({ action: 'ask_ai_start', args: { jobId, ...(open.notes ? { notes: open.notes } : {}) }, actor: ctx.actor }, ctx);
  if (data?.missing_fields) return { answer: ASK_JOB, pending: null, state: aiState(ctx, { ...open, needsNotes: true }) };
  if (status !== 200) {
    return { answer: (oldDesk(status, data) ? 'The Desk does not have the AI bid for me yet. It needs its update first.' : data?.error || "I couldn't reach the Desk.") + ' No bid was started.', pending: null, state: { view: 'status', jobId } };
  }
  const named = { ...open, jobName: data.jobName || jobName };
  return { answer: data.already ? 'The AI is already writing the bid for ' + (named.jobName || 'that job') + '. Ask me if it is ready in a moment.'
    : 'The AI is writing the bid for ' + (named.jobName || 'that job') + '. It takes about a minute. Ask me if it is ready.', pending: null, state: aiState(ctx, named) };
}
async function readAi(open, ctx) {
  const { status, data } = await deskAction({ action: 'ask_ai_read', args: { jobId: open.jobId }, actor: ctx.actor }, ctx);
  const state = aiState(ctx, open);
  if (status !== 200) return { answer: oldDesk(status, data) ? 'The Desk does not have the AI bid for me yet. It needs its update first.' : data?.error || "I couldn't reach the Desk. Ask me again in a moment.", pending: null, state };
  if (data.status === 'running') return { answer: 'Not yet. The AI is still writing it. Give it a few more seconds.', pending: null, state };
  if (data.status === 'failed') return { answer: (data.error || 'Ask AI failed.') + ' Say try again and I will.', pending: null, state };
  if (data.status !== 'ready') return { answer: 'There is no AI bid on ' + (open.jobName || 'that job') + ' yet. Say have the AI write it.', pending: null, state };
  const args = { jobId: open.jobId, runId: data.runId };
  const { data: checked } = await deskAction({ action: 'use_ai_bid', dryRun: true, args, actor: ctx.actor }, ctx);
  const preview = checked?.preview, named = { ...open, jobName: preview?.jobName || open.jobName };
  if (!preview?.canConfirm) {
    return { answer: 'The AI bid is ' + usd(data.bid) + ', but I can not put it in the Desk. ' + (preview?.error || checked?.error || 'The Desk did not answer.'), pending: null, state };
  }
  return { answer: aiReadback(data, { jobName: named.jobName, preview, voice: ctx.voice }), state: aiState(ctx, named),
    pending: { action: 'use_ai_bid', args, ai: named, hash: preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + AI_MS } };
}
async function useAi(pending, ctx) {
  const { status, data } = await deskAction({ action: 'use_ai_bid', dryRun: false, args: pending.args, hash: pending.hash, idempotencyKey: pending.idempotencyKey, actor: ctx.actor }, ctx);
  const open = pending.ai;
  if (status === 200) {
    const sheet = data.costSheet || {};
    const said = sheet.sent ? (sheet.verified ? ' The cost sheet is filled.' : ' The cost sheet rows went to Make, so check the sheet in a minute.')
      : sheet.error ? ' The Google cost sheet was not filled: ' + String(sheet.error).replace(/[.\s]+$/, '') + '.'
      : data.hasCostSheet ? ' The Google cost sheet was not filled. The cost lines are on the Cost Sheet tab.' : ' There is no Google cost sheet yet, so the cost lines are on the Cost Sheet tab.';
    return { answer: 'Saved. The AI bid for ' + (data.jobName || open.jobName) + ' is in the Desk at ' + usd(data.bid) + '.' + said + ' Open its Proposal tab, check it and press Generate PDF. Nothing went to the GC.', pending: null,
      state: bidState(ctx, { jobId: open.jobId, jobName: data.jobName || open.jobName, lines: [] }) };
  }
  if (status === 409) {
    const again = await readAi(open, ctx);
    return { ...again, answer: 'Something changed in the Desk, so nothing was saved yet. ' + again.answer };
  }
  if (status >= 500) return { answer: "I couldn't verify that it saved. Check the job's Proposal tab in the Desk before trying again.", pending: null, state: aiState(ctx, open) };
  return { answer: (data?.error || "The Desk didn't finish that.") + ' Nothing was saved.', pending: null, state: aiState(ctx, open) };
}
// One turn about an open AI bid. null when the words are about something else.
async function aiTurn(text, live, ctx) {
  const held = live?.action === 'use_ai_bid' ? live : null;
  const open = aiOpen(ctx.lastState, ctx.now()) || held?.ai;
  if (!open) return null;
  const saves = BID_SAVE.test(text) || isAiUse(text);
  const talk = isAiTalk(text, ctx.lastState, ctx.now());
  if (!(held && (saves || BID_CANCEL.test(text))) && !talk) return null;
  if (!ctx.access?.admin) return { answer: 'I can only write bids for admins.', pending: null };
  if (held && BID_CANCEL.test(text)) return { answer: "Okay, I left it. The proposal didn't change.", pending: null, state: { view: 'status', jobId: open.jobId } };
  if (held && saves) return useAi(held, ctx);
  // Something that names another job, or is its own request, goes the normal way.
  const intent = detectIntent(text), address = addressIn(text);
  if ((intent && intent !== 'ai') || (address && !open.jobName?.toLowerCase().startsWith(address.toLowerCase()))) return null;
  if (live && !held) return { answer: 'You still have something waiting for a yes. Say confirm or cancel first, then we go on with the AI bid.', pending: live, state: ctx.lastState };
  if (!open.needsNotes && (checksAi(text) || isAiUse(text))) return readAi(open, ctx);
  const price = bidPrice(text);
  if (held && price && text.length < 50) return { answer: 'The AI adds up its own price. Say use it first, then tell me your price and I will set it.', pending: held, state: ctx.lastState };
  return startAi({ ...open, notes: [open.notes, clean(text, 1500)].filter(Boolean).join('\n') }, ctx);
}

async function confirm(pending, ctx) {
  if (pending.action === 'create_opportunity') return confirmLead(pending, ctx);
  const { status, data } = await deskAction({ action: pending.action, dryRun: false, args: pending.args, hash: pending.hash, idempotencyKey: pending.idempotencyKey, actor: ctx.actor }, ctx);
  if (status === 200) {
    if (ctx.voice && pending.action === 'draft_change_order') return { answer: 'Done. I created ' + data.changeOrderName + '.', pending: null, state: nextIsGenerate(ctx, data.changeOrderId) };
    if (ctx.voice && pending.action === 'fill_cost_sheet') {
      return { answer: data.verified === false || data.updatedCells == null ? 'Sent to Make. Check the cost sheet in a minute.' : 'Done. The cost sheet is filled.', pending: null, state: nextIsGenerate(ctx, pending.args.jobId) };
    }
    if (ctx.voice && pending.action === 'generate_proposal') {
      return { answer: data.documentStarted ? "On it. Make is building it, and it'll show up in Slack." : "Make didn't start it. Say regenerate to try again.", pending: null };
    }
    if (pending.action === 'draft_change_order') {
      return { answer: 'Done. I created ' + data.changeOrderName + ' at Customer Requested, due ' + day(data.dueDate) + (data.dueDateSaved === false ? " (the due date didn't save, so set it in the Desk)" : '') + '. ' + (pending.price ? 'Say generate it and I will use ' + usd(pending.price) + '.' : 'Say generate it at a price, like generate it at 3k, or price it in the Desk.'), pending: null, state: nextIsGenerate(ctx, data.changeOrderId, pending.price) };
    }
    if (pending.action === 'describe_change_order') return { answer: 'Done. I updated the change on ' + data.jobName + '.', pending: null, state: nextIsGenerate(ctx, pending.args.jobId) };
    if (pending.action === 'fill_cost_sheet') {
      const head = data.verified === false || data.updatedCells == null
        ? 'I sent the Auto Estimate rows for ' + data.jobName + ' to Make (bid ' + usd(data.bid) + "). It's filling the cost sheet now, so check it in a minute."
        : 'Done. I filled the cost sheet for ' + data.jobName + ' (' + data.updatedCells + ' cells, bid ' + usd(data.bid) + ').';
      return { answer: head + (data.notes?.length ? ' A few notes: ' + data.notes.slice(0, 3).join('; ') + '.' : '') +
        (data.marked === false ? " The run wasn't marked as the cost sheet run." : ''), pending: null, state: nextIsGenerate(ctx, pending.args.jobId) };
    }
    if (pending.action === 'generate_proposal') {
      const doc = data.isChangeOrder ? 'CO document' : 'proposal';
      return { answer: (data.documentStarted ? "On it. I'm generating the " + doc + ' for ' + data.jobName + ', ' + usd(data.total) + ". Make is building it now and it'll show up in Slack for review." : 'I saved the ' + doc + ' fields for ' + data.jobName + ", but Make didn't start the document. Say regenerate and I'll try again, or use Edit Bid in the Desk.") +
        (data.unresolvedFields?.length ? ' GHL has no field for: ' + data.unresolvedFields.join(', ') + '.' : '') + (data.documentStarted ? " I haven't sent anything to the GC. Once you've reviewed it, send it from the Desk." : " I haven't sent anything to the GC."), pending: null };
    }
    if (pending.action === 'move_stage') return { answer: 'Done. ' + data.jobName + ' is now at ' + data.stage + '.', pending: null };
    const moved = data.isChangeOrder ? ' and the change order moved to CO in Progress.' : ' and the job moved to the job cost stage.';
    return { answer: 'Done. I started the estimate for ' + data.jobName + '. The job cost webhook went out' + (data.stageMoved ? moved : '.') + ' The cost sheet will show in the Desk when Make finishes.', pending: null };
  }
  if (status === 409 && data.preview?.canConfirm) {
    return { answer: 'Heads up, the job changed since the preview. ' + readback(data.preview, pending.args, ctx.voice), pending: { ...pending, hash: data.preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS } };
  }
  if (ctx.scoped && status >= 500) {
    return { answer: "I couldn't verify the outcome, so please check the record in the Desk before trying again.", pending: null };
  }
  return { answer: (data.error || "The Desk didn't finish that.") + " I didn't create anything.", pending: null };
}

async function texts(text, ctx) {
  if (!ctx.access?.mailbox) return 'Text access is not enabled for this sign-in.';
  const { contact } = await fields(text, ctx.extract);
  const max = ctx.voice ? 3 : 5;
  if (!contact || /\b(?:new|unread|any)\b/i.test(text) && !/\b(?:from|with)\b/i.test(text)) {
    const { conversations = [] } = await readTexts({ unread: true, limit: max }, ctx);
    if (!conversations.length) return 'No unread texts.';
    return conversations.length + ' unread text conversation' + (conversations.length === 1 ? '' : 's') + '. ' +
      conversations.map(c => c.contactName + ', ' + when(c.at) + ': ' + clean(c.lastBody, ctx.voice ? 140 : 300)).join('. ') + '.';
  }
  const data = await readTexts({ query: contact, limit: max }, ctx);
  if (data.matches && !data.messages) {
    return data.matches.length ? 'I found more than one: ' + data.matches.map(m => m.contactName).join(', ') + '. Who do you mean?' : 'No text conversation found for ' + contact + '.';
  }
  if (!data.messages?.length) return 'No texts with ' + data.contact.contactName + '.';
  return 'Last ' + data.messages.length + ' text' + (data.messages.length === 1 ? '' : 's') + ' with ' + data.contact.contactName + ', newest first. ' +
    data.messages.map(m => (m.direction === 'outbound' ? 'A2Z' : data.contact.contactName) + ', ' + when(m.at) + ': ' + clean(m.body, ctx.voice ? 200 : 500)).join('. ') + '.';
}

// A held change order draft takes its wording from a short follow-up: "write it as Remove additional walls",
// "the change is the extra back wall". Fixed patterns only, so a question never rewrites the draft.
const unquote = value => value.trim().replace(/^["“'‘]+|["”'’]+$/g, '').replace(/[.!]+$/, '').trim();
export function changeEdit(text) {
  const t = String(text || '').trim();
  if (!t || question.test(t) || addressIn(t)) return '';
  const lead = '^(?:(?:ok(?:ay)?|yeah|yes|yep|and|so|actually|please)[,\\s]+)*';
  const found = new RegExp(lead + '(?:jose[,\\s]+)?(?:please\\s+)?(?:write|put|save|set|make|call|name|label|word|describe|list)\\s+(?:it|this|that|the change(?: order)?|the description|the scope)\\s+(?:as|to|:)\\s*([\\s\\S]+)$', 'i').exec(t)?.[1]
    || new RegExp(lead + '(?:the )?(?:change|scope|description)\\s+(?:is|was|should be|will be)\\s*:?\\s*([\\s\\S]+)$', 'i').exec(t)?.[1]
    || new RegExp(lead + '(?:change|switch) (?:it|this|that) to\\s+([\\s\\S]+)$', 'i').exec(t)?.[1]
    || new RegExp(lead + '(?:it\'?s|it is) (?:for|about)\\s+([\\s\\S]+)$', 'i').exec(t)?.[1]
    || new RegExp(lead + 'as\\s+(?!soon\\b|well\\b|long\\b|far\\b)([\\s\\S]+)$', 'i').exec(t)?.[1] || '';
  return clean(unquote(found), 2000);
}
// "at 3k", "$3,000", "for 2500 dollars". The Desk contract has no price argument, so Jose says so instead of dropping or inventing it.
export function priceIn(text) {
  const m = /(?:\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k)?|\b(\d[\d,]*(?:\.\d+)?)\s?(k)\b|\b(\d[\d,]*(?:\.\d+)?)\s?(?:dollars|bucks)\b)/i.exec(String(text || ''));
  if (!m) return 0;
  const n = Number((m[1] || m[3] || m[5]).replace(/,/g, ''));
  return Math.round(n * (m[2] || m[4] ? 1000 : 1)) || 0;
}
const priceHeld = amount => amount ? " I'll use " + usd(amount) + ' as the price when you generate it.' : '';
// "Yes create it in the estimating desk" is a yes to the lead that was just read back.
const LEAD_CONFIRM = /^\s*(?:(?:ok(?:ay)?|yeah|yes|yep|yup|sure|please|go ahead and|jose)[,\s]+)*(?:create|make|add|book|open|put)\s+(?:it|that|the (?:opportunity|lead))(?:\s+(?:in(?:to)?|on|to) the (?:(?:estimating )?desk|demo pipeline|pipeline)|\s+(?:now|please|for me|jose))*[\s.!]*$/i;
const CONFIRM_HELD = /^\s*(?:(?:ok(?:ay)?|yeah|yes|yep|yup|sure|please)[,\s]+)*(?:confirm(?:ed)?|do it|go ahead|looks good|sounds good|that works|approved?|create it|start it|yes|yeah|yep|yup)[\s.!]*$/i;

// ctx: { env, fetchImpl, signal, actor, access: { admin, mailbox }, extract(text) -> object, voice, now }
// Returns null when the request is not for this handler, else { answer, pending }.
// pending: the stored preview (or null to clear it). The caller saves it per session or per user.
export async function joseDesk(text, pending, input) {
  const ctx = { now: Date.now, ...input };
  // A preview set aside because the caller moved on to something else is not confirmed by a later "confirm".
  const live = pending && pending.expires > ctx.now() && !pending.suspended ? pending : null;
  try {
    const aiBid = await aiTurn(text, live, ctx);
    if (aiBid) return aiBid;
    const bidding = await bidTurn(text, live, ctx);
    if (bidding) return bidding;
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return { answer: 'I lost the Desk for a moment. Nothing was saved. Say that again.', pending: live };
  }
  const confirmed = (live?.action === 'create_opportunity' && LEAD_CONFIRM.test(text)) || (ctx.scoped ? CONFIRM_HELD.test(text) : confirmWords.test(text));
  if (live && confirmed) {
    if (!ctx.access?.admin) return { answer: "I can only do that for admins.", pending: null };
    return confirm(live, ctx);
  }
  // "No, the phone is ..." corrects the lead instead of throwing it away.
  const correcting = live?.action === 'create_opportunity' && Object.keys(leadFields(text)).length > 0;
  if (live && cancelWords.test(text) && !correcting) return { answer: "No problem, I canceled that. I didn't create anything.", pending: null };
  if (live?.action === 'draft_change_order' && ctx.access?.admin) {
    const detected = detectIntent(text);
    const edited = detected ? '' : changeEdit(text);
    if (edited) {
      try {
        const next = await previewAction('draft_change_order', { ...live.args, description: edited }, ctx);
        return { ...next, pending: next.pending || live, state: ctx.lastState || undefined };
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        return { answer: "I couldn't update the draft. Nothing was created.", pending: live };
      }
    }
    if (['generate', 'fill', 'proposal'].includes(detected)) {
      return { answer: "That change order isn't created yet. I'm holding the draft. Say confirm to create it, then I can fill the cost sheet and generate the CO. Or tell me the change and I'll update the draft." + priceHeld(priceIn(text)), pending: priceIn(text) ? { ...live, price: priceIn(text) } : live, state: ctx.lastState || undefined };
    }
  }
  const follow = followUpIntent(text, ctx.lastState, ctx.now());
  let intent = detectIntent(text) || follow || (correcting && ctx.lastState?.joseLead ? 'lead' : null);
  // "Just create the opportunity, don't write it yet" right after a change order or estimate means that request,
  // not a new lead. A lead needs an address or the word lead in the sentence, or no other request in progress.
  if (intent === 'lead' && follow && follow !== 'lead' && !addressIn(text) && !/\bleads?\b/i.test(text)) intent = follow;
  if (!intent && isAuthorAsk(text) && (live || ctx.lastState?.joseIntent || ctx.lastState?.jobId || job_.test(text))) return { answer: live?.action === 'draft_change_order' ? AUTHOR_HELD : AUTHOR_NONE, pending: live };
  if (!intent) {
    if (pending && !live && confirmed) return { answer: pending.suspended ? "I set that preview aside when you moved on to something else, so I didn't confirm it. Ask me again and I'll rebuild it." : "That preview timed out. Ask me again and I'll rebuild it.", pending: null };
    return null;
  }
  if (intent === 'send') {
    return { answer: "I won't send anything myself. I can generate the proposal or CO, Make posts it in Slack for review, and you send it from the Desk. Nothing was sent.", pending: live };
  }
  // A reply to "Which job?" or a numbered choice continues the same request, with the change it already heard.
  const carried = ctx.lastState?.joseNeedsJob && ctx.lastState.joseIntent === intent && Number(ctx.lastState.joseAt) > ctx.now() - FOLLOW_MS ? ctx.lastState : null;
  const remember = (state, extra = {}) => (state ? { ...state, joseIntent: intent, joseAt: ctx.now(), ...extra } : state);
  try {
    if (intent === 'texts') return { answer: await texts(text, ctx), pending: live };
    if (intent === 'lookup') {
      const query = (await fields(text, ctx.extract)).job || /\b\d{2,6}\s+[^?.!,]+/.exec(text)?.[0] || '';
      if (!query) return { answer: 'Which job? Give me the address.', pending: live };
      const { jobs = [] } = await findJobs(query, { limit: ctx.voice ? 3 : 5 }, ctx);
      if (!jobs.length) return { answer: "I don't see anything in Demo, Labor, Containers or Change Orders for " + query + '.', pending: live };
      return { answer: (jobs.length === 1 ? 'Found it: ' : 'I found ' + jobs.length + ': ') + jobs.map(describe).join('. ') + '.', pending: live };
    }
    if (!ctx.access?.admin) return { answer: "I can only do leads, change orders, estimates and proposals for admins, and this sign-in isn't one.", pending: live };
    if (intent === 'lead') {
      const prior = ctx.lastState?.joseLead && Number(ctx.lastState.joseAt) > ctx.now() - FOLLOW_MS ? ctx.lastState.joseLead : {};
      const part = splitLead(text);
      const args = { ...prior, ...leadAnswer(part.lead, ctx.lastState) };
      // "... and have the AI write the bid": held through every question about the lead, started once the lead exists.
      const aiNext = part.ai ? { notes: aiNotes(part.ai) } : ctx.lastState?.joseLead ? ctx.lastState.joseAiNext : null;
      const result = args.address ? await previewLead(args, ctx) : { answer: "Sure, what's the job address for the new lead?", pending: live, state: leadState(ctx, args) };
      if (!aiNext) return result;
      return { ...result, state: { ...result.state, joseAiNext: aiNext }, ...(result.pending?.action === 'create_opportunity' && result.pending !== live
        ? { pending: { ...result.pending, aiNext }, answer: result.answer + " Then I'll have the AI write the bid." } : {}) };
    }
    // With an address in the sentence the Desk lookup does not need the model's answer, so the two run together.
    const picked = choiceIn(text) || null;
    const chosenId = carried && picked ? carried.choices?.[Number(picked) - 1] : null;
    // A change order is for a won job: a list of records at the address is narrowed to won jobs before Jose asks which.
    const eligible = intent === 'change' ? { eligible: 'change_order' } : {};
    // No address in this message and a job already in focus (just read, or just picked): that job is the one, not a search for the change wording.
    // The preview names the job and nothing is written until confirm.
    const sameRequest = !ctx.lastState?.joseIntent || inBidMode(ctx.lastState, ctx.now()); // the last turn was a read, not a request still waiting on something
    const focusId = !chosenId && !addressIn(text) && FOCUS_INTENTS.includes(intent) && sameRequest ? ctx.lastState?.jobId || null : null;
    if (intent === 'bid' && live?.action === 'write_bid') {
      const address = addressIn(text);
      const more = openingWork(text, address);
      if (!address || live.bid.jobName?.toLowerCase().startsWith(address.toLowerCase())) return more ? await previewBid({ ...applyBidTalk(more, live.bid).bid, dirty: true }, ctx) : { answer: bidReadback(live.bid, { voice: ctx.voice }), pending: live, state: bidState(ctx, live.bid) };
      return { answer: 'You have a bid for ' + live.bid.jobName + ' that is not saved. Say save it or cancel first.', pending: live, state: bidState(ctx, live.bid) };
    }
    if (intent === 'generate' && live?.action === 'write_bid') return { answer: 'That bid is not saved yet. Say save it first.', pending: live, state: bidState(ctx, live.bid) };
    const early = ctx.resolveJob && !chosenId && !focusId && (intent === 'change' || intent === 'describe') && addressIn(text) ? ctx.resolveJob(text, '', eligible) : null;
    early?.catch(() => {});
    const heard = await fields(text, ctx.extract, intent);
    const job = heard.job || addressIn(text);
    const change = heard.change || (carried?.joseChange ?? '');
    const askJob = (state) => ({ joseIntent: intent, joseAt: ctx.now(), joseNeedsJob: true, ...(change ? { joseChange: change } : {}), ...state });
    if (intent === 'describe' && !change) return { answer: "What changed? You can say it like: the change on change order 1 for 123 Main is the extra back wall.", pending: live };
    const target = intent === 'stage' ? stageTarget(text) : '';
    if (intent === 'stage' && !target) return { answer: "Which stage? I can move it to Contacted, Proposal In Progress or CO in Progress.", pending: live };
    // "at 3k" in this message, or the price heard while the draft was held, for the same record.
    const priceFor = id => priceIn(text) || (ctx.lastState?.josePrice && ctx.lastState.jobId === id && Number(ctx.lastState.joseAt) > ctx.now() - FOLLOW_MS ? ctx.lastState.josePrice : 0);
    // The bid: open it on that job, with any work said in the same breath or before Jose asked which job.
    const work = intent === 'ai' ? aiNotes(text, addressIn(text)) || carried?.joseWork || '' : intent === 'bid' ? openingWork(text, addressIn(text)) || carried?.joseWork || '' : '';
    const openAi = (id, name = '') => {
      if (live && !['write_bid', 'use_ai_bid'].includes(live.action)) return { answer: 'You still have something waiting for a yes. Say confirm or cancel first, then I will get the AI on it.', pending: live, state: ctx.lastState };
      if (isAiCheck(text)) return readAi({ jobId: id, jobName: name }, ctx);
      // Scope already told to Jose for this job goes along, saved or not.
      const told = ctx.lastState?.joseBid?.jobId === id ? ctx.lastState.joseBid : null;
      return startAi({ jobId: id, jobName: name || told?.jobName || '', notes: [...(told?.lines || []).map(lineText), work].filter(Boolean).join('\n') }, ctx);
    };
    const openBid = (id, name = '') => {
      const same = ctx.lastState?.joseBid?.jobId === id ? ctx.lastState.joseBid : { jobId: id, jobName: name, lines: [] };
      if (work) return previewBid({ ...applyBidTalk(work, same).bid, dirty: true }, ctx);
      return { answer: same.lines.length ? bidReadback(same, { voice: ctx.voice }) : (same.jobName ? 'Okay, the bid for ' + same.jobName + '. ' : 'Okay. ') + NO_SCOPE, pending: live, state: bidState(ctx, same) };
    };
    const actionFor = (picked) => {
      if (intent === 'change') return ['draft_change_order', { jobId: picked.id, description: change || 'TBD', requestedBy: clean(ctx.actorName || ctx.actor, 120) }];
      if (intent === 'proposal') return ['start_proposal', { jobId: picked.id }];
      if (intent === 'describe') return ['describe_change_order', { jobId: picked.id, description: change }];
      if (intent === 'fill') return ['fill_cost_sheet', { jobId: picked.id }];
      if (intent === 'generate') return ['generate_proposal', { jobId: picked.id, ...(priceFor(picked.id) ? { total: String(priceFor(picked.id)) } : {}) }];
      // "in progress" alone: the Desk reads it as CO in Progress on a change order, Proposal In Progress on a job.
      return ['move_stage', { jobId: picked.id, stage: target === 'in_progress_any' ? 'in_progress' : target }];
    };
    if (ctx.resolveJob) {
      const resolved = chosenId ? { verified: true, state: { view: carried.view, offset: 0, jobId: chosenId } }
        : focusId ? { verified: true, state: { view: ctx.lastState.view || 'status', offset: 0, jobId: focusId } }
        : await (early || ctx.resolveJob(text, job, eligible));
      const jobId = resolved.verified ? resolved.state?.jobId : null;
      if (!jobId) return { answer: resolved.answer, pending: live, state: remember(resolved.state, { joseNeedsJob: true, ...(work ? { joseWork: work } : {}), ...(change ? { joseChange: change } : {}) }) };
      if (intent === 'ai') return await openAi(jobId, resolved.answer ? clean(resolved.answer.split('\n')[0], 160) : '');
      if (intent === 'bid') return await openBid(jobId, resolved.answer ? clean(resolved.answer.split('\n')[0], 160) : '');
      const [action, args] = actionFor({ id: jobId });
      const next = await previewAction(action, args, ctx);
      // No proposal and no estimate on a job: Jose can write it from what he is told.
      if (intent === 'generate' && next.noProposal) return { answer: next.answer + " Or tell me the scope and I'll write the bid.", pending: null, state: bidState(ctx, { jobId, jobName: '', lines: [] }) };
      return { ...next, state: remember(resolved.state) };
    }
    const examples = {
      change: ctx.voice ? 'Sure. Which job is the change order for?' : 'Sure. Which job is the change order for? For example: draft a change order on 123 Main for 400 square feet of extra drywall demo.',
      bid: 'Sure. Which job is the bid for? Give me the address.',
      ai: 'Sure. Which job should the AI bid? Give me the address.',
      proposal: 'Sure. Which job should I start the estimate on?',
      describe: 'Which change order? Give me the job address with it.',
      fill: 'Which job or change order should I fill the cost sheet for?',
      generate: 'Which job or change order should I generate?',
      stage: 'Which job or change order should I move?',
    };
    if (!job) return { answer: examples[intent], pending: live, state: askJob(work ? { joseWork: work } : {}) };
    // Change orders hang off won Demo jobs (Labor and Containers are searched so Jose can say why not).
    // Everything else works on Demo jobs and on change orders.
    const pipelines = intent === 'change' ? ['demo', 'labor', 'containers'] : ['demo', 'change_orders'];
    const { jobs = [] } = await findJobs(job, { won: intent === 'change', limit: 3, pipelines }, ctx);
    const choice = pick(jobs);
    if (choice.none) return { answer: "I couldn't find " + (intent === 'change' ? 'a won job' : 'a Demo job or change order') + ' matching ' + job + '. Check the address and try again.', pending: live };
    if (choice.choices) return { answer: 'I found a few: ' + choice.choices.join(', ') + '. Which one? Give me the full address.', pending: live, state: askJob() };
    if (intent === 'change' && choice.job.pipeline !== 'demo') {
      return { answer: choice.job.name + ' is in ' + pipelineOf(choice.job) + ". I can only draft change orders on won Demo jobs, so I didn't create anything.", pending: live };
    }
    if (intent === 'describe' && choice.job.pipeline !== 'change_orders') {
      return { answer: choice.job.name + " isn't a change order. Tell me the change order number along with the job.", pending: live };
    }
    if (intent === 'ai') return await openAi(choice.job.id, choice.job.name);
    if (intent === 'bid') return await openBid(choice.job.id, choice.job.name);
    const [action, args] = actionFor(choice.job);
    const next = await previewAction(action, args, ctx);
    return { ...next, state: { jobId: choice.job.id, joseIntent: intent, joseAt: ctx.now() } };
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return { answer: (error.status && error.message ? error.message : 'That lookup failed.') + " I didn't create anything.", pending: live };
  }
}
