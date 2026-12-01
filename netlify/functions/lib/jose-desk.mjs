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
import { deskAction } from './estimating-actions.mjs';
import { findJobs, readTexts } from './edge.mjs';

export const PENDING_MS = 5 * 60000;
const confirmWords = /^\s*(?:yes|yeah|yep|confirm(?:ed)?|do it|go ahead|create it|start it|approved?)\b/i;
const cancelWords = /^\s*(?:no|nope|cancel|stop|never ?mind|don'?t)\b/i;
// Questions about change orders or proposals go to the normal agents, not to a write.
const question = /^\s*(?:jose[,\s]+)?(?:how|what|which|when|why|who|did|does|is|are|were|was|show|list|count)\b/i;
const job_ = /\b(?:proposals?|bids?|change[- ]?orders?|c\.?\s?o\.?s?|estimates?|quotes?)\b/i;
const intents = {
  send: text => !question.test(text) && /\b(?:send|resend|submit|deliver|mark (?:it |them )?(?:as )?sent|move (?:it )?to (?:proposal |co )?sent)\b/i.test(text) && job_.test(text) &&
    !/\b(?:texts?|sms|e-?mails?|inbox|reply|thread)\b/i.test(text),
  generate: text => !question.test(text) && /\b(?:generate|regenerate|re-generate|build|rebuild)\b/i.test(text) && job_.test(text) &&
    !/\b(?:views?|modules?|cards?|panels?|sql|dashboards?|reports?|charts?|kpis?)\b/i.test(text),
  fill: text => !question.test(text) && /\b(?:fill|populate|copy|push|put|update|load)\b/i.test(text) && /\bcost ?sheets?\b/i.test(text),
  describe: text => !question.test(text) && /\b(?:change[- ]?orders?|c\.?\s?o\.?)\b/i.test(text) &&
    (/\b(?:the change (?:is|was)|change was|it'?s for|describe|description|scope (?:is|was)|update the (?:change|scope))\b/i.test(text) ||
      /\b(?:change[- ]?order|c\.?\s?o\.?)\b.*\b(?:is|was)\s+(?:for\s+)?(?:the|a|an|to|\d)\b/i.test(text)) &&
    !/\b(?:draft|create|make|open|new|add|put in)\b/i.test(text),
  stage: text => !question.test(text) && /\b(?:move|mark|set|put|reopen|back to)\b/i.test(text) &&
    /\b(?:contacted|proposal in progress|co in progress|in progress|reopen)\b/i.test(text) && !/\bwork in progress\b/i.test(text),
  texts: text => /\b(?:texts?|sms|text messages?)\b/i.test(text) && !/\be-?mails?\b/i.test(text),
  change: text => !question.test(text) && /\b(?:change[- ]?orders?|c\.?\s?o\.?)\b/i.test(text) &&
    (/\b(?:draft|create|make|start|write|open|new|add|put in|do)\b/i.test(text) || /\b(?:change[- ]?order|c\.?\s?o\.?)\s+(?:on|for|at)\b/i.test(text)),
  lookup: text => /\b(?:look ?up|pull up|find|check on|where(?:'s| is| are we on)|what(?:'s| is) the (?:stage|status))\b/i.test(text) &&
    /\b\d{2,6}\s+[a-z]/i.test(text) && !/\b(?:e-?mails?|inbox|texts?|sms)\b/i.test(text),
  proposal: text => !question.test(text) && /\b(?:proposal|estimate|bid)\b/i.test(text) && /\b(?:start|begin|kick off|work on|open|get going on|run)\b/i.test(text),
};
const clean = (value, max) => (typeof value === 'string' ? value.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const when = at => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const day = iso => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' }) : iso);

export const WRITE_INTENTS = ['send', 'generate', 'fill', 'describe', 'stage', 'proposal', 'change'];

export function detectIntent(text) {
  if (intents.send(text)) return 'send';
  if (intents.generate(text)) return 'generate';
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
const followUpWords = /^\s*(?:(?:ok(?:ay)?|yes|yeah|no|just|then|please|go ahead and|can you|could you)[,\s]+)*(?:create|make|open|draft|start|do|generate|build|fill|run)\b|\bdon'?t (?:write|price|generate|fill|describe)\b/i;
export const FOLLOW_MS = 10 * 60000;
export function followUpIntent(text, state, now = Date.now()) {
  if (!state?.joseIntent || !WRITE_INTENTS.includes(state.joseIntent) || state.joseIntent === 'send') return null;
  if (!(Number(state.joseAt) > now - FOLLOW_MS) || question.test(text) || !followUpWords.test(text)) return null;
  return state.joseIntent;
}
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

async function fields(text, extract, intent) {
  let out = null;
  if (extract) { try { out = await extract(text); } catch { out = null; } }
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
function readback(preview, args) {
  if (preview.action === 'draft_change_order') {
    const tbd = !args.description || /^tbd$/i.test(args.description);
    return 'Ready: ' + preview.coName + '. Change: ' + (tbd ? 'TBD (add it later before generating)' : args.description) + '. Due ' + day(preview.dueDate) + '. Nothing goes to the GC. Say confirm to create it, or cancel.';
  }
  if (preview.action === 'describe_change_order') {
    return 'Ready to set the change on ' + preview.jobName + ' to: ' + args.description + (preview.previous ? ' (was: ' + preview.previous + ')' : '') + '. Say confirm, or cancel.';
  }
  if (preview.action === 'fill_cost_sheet') {
    return 'Ready to fill the cost sheet for ' + preview.jobName + ' from the Auto Estimate: ' + preview.lines + ' line' + (preview.lines === 1 ? '' : 's') + ', bid ' + usd(preview.bid) +
      '. Make writes it over the Job Costing input rows and markup. Say confirm, or cancel.';
  }
  if (preview.action === 'generate_proposal') {
    const what = preview.isChangeOrder ? 'the CO document' : 'the proposal';
    return 'Ready to generate ' + what + ' for ' + preview.jobName + ' (' + (preview.stage || 'unknown stage') + '), ' + usd(preview.total) + ' from the ' + preview.source +
      (preview.estimateNumber ? ', estimate ' + preview.estimateNumber : '') + '. It moves to ' + preview.target + (preview.revision ? ' as a new revision' : '') +
      (preview.missing?.length ? '. Missing: ' + preview.missing.join(', ').replace(/_/g, ' ') : '') + '. Nothing is sent. Say confirm, or cancel.';
  }
  if (preview.action === 'move_stage') {
    return 'Ready to move ' + preview.jobName + ' from ' + (preview.stage || 'unknown stage') + ' to ' + preview.target + '. Say confirm, or cancel.';
  }
  const move = preview.isChangeOrder ? ' and moves it to CO in Progress' : ' and moves it to the job cost stage';
  return 'Ready to start the estimate for ' + preview.jobName + ' (' + (preview.stage || 'unknown stage') + '). This sends the job cost webhook' +
    (preview.movesStage ? move : ' and keeps its stage') + '. Say confirm to start it, or cancel.';
}

async function previewAction(action, args, ctx) {
  const { status, data } = await deskAction({ action, dryRun: true, args, actor: ctx.actor }, ctx);
  if (status === 422) return { answer: 'The Desk needs more detail: ' + (data.missing_fields || []).join(', ') + '.', pending: null };
  if (status !== 200 || !data.preview) return { answer: data.error || 'The Desk could not build a preview. Nothing was created.', pending: null };
  const preview = data.preview;
  if (!preview.canConfirm) return { answer: (preview.error || 'The Desk will not allow this.') + ' Nothing was created.', pending: null };
  return {
    answer: readback(preview, args),
    pending: { action, args, hash: preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS },
  };
}

async function confirm(pending, ctx) {
  const { status, data } = await deskAction({ action: pending.action, dryRun: false, args: pending.args, hash: pending.hash, idempotencyKey: pending.idempotencyKey, actor: ctx.actor }, ctx);
  if (status === 200) {
    if (pending.action === 'draft_change_order') {
      return { answer: 'Created ' + data.changeOrderName + ' at Customer Requested, due ' + day(data.dueDate) + (data.dueDateSaved === false ? ' (the due date did not save, set it in the Desk)' : '') + '. Open the Desk to price it and generate the CO.', pending: null };
    }
    if (pending.action === 'describe_change_order') return { answer: 'Updated the change on ' + data.jobName + '.', pending: null };
    if (pending.action === 'fill_cost_sheet') {
      const head = data.verified === false || data.updatedCells == null
        ? 'Sent the Auto Estimate rows for ' + data.jobName + ' to Make (bid ' + usd(data.bid) + '). Make is filling the cost sheet; check it in a minute.'
        : 'Filled the cost sheet for ' + data.jobName + ' (' + data.updatedCells + ' cells, bid ' + usd(data.bid) + ').';
      return { answer: head + (data.notes?.length ? ' Notes: ' + data.notes.slice(0, 3).join('; ') + '.' : '') +
        (data.marked === false ? ' The run was not marked as the cost sheet run.' : ''), pending: null };
    }
    if (pending.action === 'generate_proposal') {
      const doc = data.isChangeOrder ? 'CO document' : 'proposal';
      return { answer: (data.documentStarted ? 'Generating the ' + doc + ' for ' + data.jobName + ', ' + usd(data.total) + '. Make is building it now.' : 'Saved the ' + doc + ' fields for ' + data.jobName + ', but Make did not start the document. Use Edit Bid in the Desk to retry.') +
        (data.unresolvedFields?.length ? ' GHL has no field for: ' + data.unresolvedFields.join(', ') + '.' : '') + ' Review and send it from the Desk.', pending: null };
    }
    if (pending.action === 'move_stage') return { answer: 'Moved ' + data.jobName + ' to ' + data.stage + '.', pending: null };
    const moved = data.isChangeOrder ? ' and the change order moved to CO in Progress.' : ' and the job moved to the job cost stage.';
    return { answer: 'Estimate started for ' + data.jobName + '. The job cost webhook was sent' + (data.stageMoved ? moved : '.') + ' The cost sheet shows in the Desk when Make finishes.', pending: null };
  }
  if (status === 409 && data.preview?.canConfirm) {
    return { answer: 'The job changed since the preview. ' + readback(data.preview, pending.args), pending: { ...pending, hash: data.preview.hash, idempotencyKey: randomUUID(), expires: ctx.now() + PENDING_MS } };
  }
  if (ctx.scoped && status >= 500) {
    return { answer: 'The Desk could not verify the outcome. Check the record before retrying.', pending: null };
  }
  return { answer: (data.error || 'The Desk did not complete it.') + ' Nothing was created.', pending: null };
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

// ctx: { env, fetchImpl, signal, actor, access: { admin, mailbox }, extract(text) -> object, voice, now }
// Returns null when the request is not for this handler, else { answer, pending }.
// pending: the stored preview (or null to clear it). The caller saves it per session or per user.
export async function joseDesk(text, pending, input) {
  const ctx = { now: Date.now, ...input };
  const live = pending && pending.expires > ctx.now() ? pending : null;
  const confirmed = ctx.scoped ? /^(?:confirm|yes[, ]+confirm)[.!]?$/i.test(text.trim()) : confirmWords.test(text);
  if (live && confirmed) {
    if (!ctx.access?.admin) return { answer: 'Administrator access is required.', pending: null };
    return confirm(live, ctx);
  }
  if (live && cancelWords.test(text)) return { answer: 'Canceled. Nothing was created.', pending: null };
  const intent = detectIntent(text) || followUpIntent(text, ctx.lastState, ctx.now());
  if (!intent) {
    if (pending && !live && confirmed) return { answer: 'That preview expired. Ask again and I will rebuild it.', pending: null };
    return null;
  }
  if (intent === 'send') {
    return { answer: 'I stop before sending. I can generate the proposal or CO; review and send it from the Desk. Nothing was sent.', pending: live };
  }
  const remember = state => (state ? { ...state, joseIntent: intent, joseAt: ctx.now() } : state);
  try {
    if (intent === 'texts') return { answer: await texts(text, ctx), pending: live };
    if (intent === 'lookup') {
      const query = (await fields(text, ctx.extract)).job || /\b\d{2,6}\s+[^?.!,]+/.exec(text)?.[0] || '';
      if (!query) return { answer: 'Which job? Say the address.', pending: live };
      const { jobs = [] } = await findJobs(query, { limit: ctx.voice ? 3 : 5 }, ctx);
      if (!jobs.length) return { answer: 'Nothing in Demo, Labor, Containers or Change Orders matches ' + query + '.', pending: live };
      return { answer: (jobs.length === 1 ? 'Found ' : 'Found ' + jobs.length + ': ') + jobs.map(describe).join('. ') + '.', pending: live };
    }
    if (!ctx.access?.admin) return { answer: 'Administrator access is required for change orders, estimates and proposals.', pending: live };
    const { job, change } = await fields(text, ctx.extract, intent);
    if (intent === 'describe' && !change) return { answer: 'What changed? Say it like: the change on change order 1 for 123 Main is the extra back wall.', pending: live };
    const target = intent === 'stage' ? stageTarget(text) : '';
    if (intent === 'stage' && !target) return { answer: 'Which stage? I can move to Contacted, Proposal In Progress or CO in Progress.', pending: live };
    const actionFor = (picked) => {
      if (intent === 'change') return ['draft_change_order', { jobId: picked.id, description: change || 'TBD', requestedBy: clean(ctx.actorName || ctx.actor, 120) }];
      if (intent === 'proposal') return ['start_proposal', { jobId: picked.id }];
      if (intent === 'describe') return ['describe_change_order', { jobId: picked.id, description: change }];
      if (intent === 'fill') return ['fill_cost_sheet', { jobId: picked.id }];
      if (intent === 'generate') return ['generate_proposal', { jobId: picked.id }];
      // "in progress" alone: the Desk reads it as CO in Progress on a change order, Proposal In Progress on a job.
      return ['move_stage', { jobId: picked.id, stage: target === 'in_progress_any' ? 'in_progress' : target }];
    };
    if (ctx.resolveJob) {
      const resolved = await ctx.resolveJob(text, job);
      const jobId = resolved.verified ? resolved.state?.jobId : null;
      if (!jobId) return { answer: resolved.answer, pending: live, state: remember(resolved.state) };
      const [action, args] = actionFor({ id: jobId });
      const next = await previewAction(action, args, ctx);
      return { ...next, state: remember(resolved.state) };
    }
    const examples = {
      change: 'Which job? For example: draft a change order on 123 Main for 400 square feet of extra drywall demo.',
      proposal: 'Which job should I start the estimate on?',
      describe: 'Which change order? Say the job address with it.',
      fill: 'Which job or change order should I fill the cost sheet for?',
      generate: 'Which job or change order should I generate?',
      stage: 'Which job or change order should I move?',
    };
    if (!job) return { answer: examples[intent], pending: live };
    // Change orders hang off won Demo jobs (Labor and Containers are searched so Jose can say why not).
    // Everything else works on Demo jobs and on change orders.
    const pipelines = intent === 'change' ? ['demo', 'labor', 'containers'] : ['demo', 'change_orders'];
    const { jobs = [] } = await findJobs(job, { won: intent === 'change', limit: 3, pipelines }, ctx);
    const choice = pick(jobs);
    if (choice.none) return { answer: 'I could not find ' + (intent === 'change' ? 'a won job' : 'a Demo job or change order') + ' matching ' + job + '.', pending: live };
    if (choice.choices) return { answer: 'I found ' + choice.choices.join(', ') + '. Say the full address.', pending: live };
    if (intent === 'change' && choice.job.pipeline !== 'demo') {
      return { answer: choice.job.name + ' is in ' + pipelineOf(choice.job) + '. The Desk only drafts change orders on won Demo jobs. Nothing was created.', pending: live };
    }
    if (intent === 'describe' && choice.job.pipeline !== 'change_orders') {
      return { answer: choice.job.name + ' is not a change order. Say the change order number with the job.', pending: live };
    }
    const [action, args] = actionFor(choice.job);
    const next = await previewAction(action, args, ctx);
    return { ...next, state: { jobId: choice.job.id, joseIntent: intent, joseAt: ctx.now() } };
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    return { answer: (error.status && error.message ? error.message : 'That lookup failed.') + ' Nothing was created.', pending: live };
  }
}
