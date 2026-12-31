import { addressIn, choiceIn, detectIntent, followUpIntent, isReferent, WRITE_INTENTS } from './jose-desk.mjs';
import { capabilityAnswer, classifyFailure, isCountQuestion, isDispatchQuestion, isNewRequest, parseLookup } from './jose-task.mjs';
import { looksLikeSecret } from './jose-execution/secretguard.mjs';

// Structured Desk text may contain contact details pasted into a scope or request.
function safeItemText(value) {
  if (typeof value === 'string') return looksLikeSecret(value) ? '[redacted]' :
    value.replace(/(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g, '[phone]');
  if (Array.isArray(value)) return value.map(safeItemText);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, ['id', 'parentJobId', 'runId'].includes(k) ? v : safeItemText(v)]));
  return value;
}

// Only the authenticated editor tool may receive original contact numbers.
// Credentials remain masked even on this path.
function editorText(value) {
  if (typeof value === 'string') return looksLikeSecret(value) ? '[redacted]' : value;
  if (Array.isArray(value)) return value.map(editorText);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, editorText(v)]));
  return value;
}

export { addressIn };

const deskWords = /\b(?:estimating desk|jobs?|bids?|proposal(?:s)?|estimates?|takeoffs?|cost sheets?|change[- ]orders?|planhub)\b/i;
const outsideDesk = /\b(?:e-?mails?|inbox|texts?|sms|calendar|slack)\b/i;
const mutation = /^(?:(?:hey|hi|hello|yo|ok(?:ay)?)[,\s]+)*(?:jose[,\s]+)?(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:send|resend|delete|cancel|submit|move|change|mark|update|edit|set|run|generate|assign|trigger|approve|reject|create|draft|start|add|upload|book|award|redo)\b/i;
const followUp = /^(?:(?:what|how) about |and |when |was |is |did |what |show |open |view |pull |where |can you )|\b(?:that one|this one|same job|next page|more results)\b/i;
const readOpen = /^(?:(?:hey|hi|hello|yo|ok(?:ay)?)[,\s]+)*(?:jose[,\s]+)?(?:please\s+)?(?:open|view|show|pull up)\b/i;

function viewFor(text) {
  if (/\b(?:preliminary notice|prelim|sunray)\b/i.test(text)) return 'prelim';
  if (/\b(?:sent|submitted|submission)\b/i.test(text) && /\b(?:due|evaluat(?:e|ed|ion)|scheduled|created|updated)\b/i.test(text)) return 'dates';
  if (/\bevaluat(?:e|ed|ion)\b/i.test(text)) return 'evaluation';
  if (/\b(?:scheduled|schedule date)\b/i.test(text)) return 'scheduled';
  if (/\b(?:last updated|updated when|when .*updated)\b/i.test(text)) return 'updated';
  if (/\b(?:created|creation date)\b/i.test(text)) return 'created';
  if (/\b(?:all (?:the )?dates|timeline|key dates)\b/i.test(text)) return 'dates';
  if (/\b(?:due|deadline)\b/i.test(text)) return 'due';
  if (/\b(?:sent|when.*(?:send|submit)|submission date)\b/i.test(text)) return 'sent';
  if (/\b(?:pdf|download)\b/i.test(text)) return 'pdf';
  if (/\b(?:cost sheet|costsheet|spreadsheet)\b/i.test(text)) return 'cost';
  if (/\btakeoffs?\b/i.test(text)) return 'takeoff';
  if (/\b(?:change[- ]orders?|cos)\b/i.test(text)) return 'change_orders';
  if (/\b(?:links?|planhub|photos)\b/i.test(text)) return 'links';
  if (/\b(?:status|stage|where are we|how is)\b/i.test(text)) return 'status';
  if (/\bproposal\b/i.test(text)) return 'proposal';
  if (/\bestimate\b/i.test(text)) return 'estimate';
  return null;
}

export function projectIn(text) {
  const t = text.replace(/^jose[,\s]+/i, '').replace(/^(?:i mean(?:t)?|no|ok(?:ay)?|and|so)[,\s]+/i, '').replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '').replace(/[?.!]+$/, '');
  const quoted = /["“]([^"”]+)["”]/.exec(t)?.[1];
  if (quoted) return quoted;
  const embedded = /^(?:(?:when|where|how) (?:was|did|is)|(?:our|the))\s+(?:(?:our|the)\s+)?(.+?)\s+(?:bid|job|project)\b/i.exec(t)?.[1];
  if (embedded && !/^(?:this|that|we|it)$/i.test(embedded)) return embedded.trim().slice(0, 250);
  const target = /\b(?:for|on|of|about|at)\s+(?:our\s+|the\s+)?(.+)$/i.exec(t)?.[1]
    || /^(?:what(?:'s| is) (?:the )?(?:status (?:of|on) )?|how(?:'s| is) |where (?:are we on|is) |(?:please )?(?:check on|look up|find|open|view|show(?: me)?|pull up) )(?:our |the )?(.+)$/i.exec(t)?.[1]
    || /^(?:our |the )?(.+?)\s+(?:job|bid|proposal|estimate)(?:\s+status)?$/i.exec(t)?.[1];
  // A back-reference ("the TI that we just talked about") or a bare descriptor ("the drafted proposal") names no job:
  // let the job already in focus carry instead of searching the Desk for the sentence.
  if (target && (/\b(?:we|you|i)\s+(?:were\s+|just\s+|already\s+)*(?:talk(?:ed|ing)|spoke|discuss(?:ed|ing)|look(?:ed|ing)|mention(?:ed)?|said|pick(?:ed)?|chose|had)\b|\b(?:from|like)\s+(?:before|earlier)\b|\bearlier\b|\bjust now\b/i.test(target)
    || /^(?:(?:the|our|a|an)\s+)?(?:(?:drafted|draft|latest|current|new|last|recent|saved|open|existing|final|attached)\s+)*(?:proposal|estimate|cost sheet|takeoff|pdf|bid|job|status|draft)s?$/i.test(target.trim()))) return '';
  if (!target || /^(?:me|us|you|him|her|them|now|today|tomorrow|later|\$?\d[\d,.]*\s?(?:k|dollars|bucks)?)$/i.test(target.trim()) || /^(?:(?:it|this|that)(?: one| job| bid| proposal)?|(?:the )?(?:proposal|estimate|cost sheet|job|bid|takeoffs?|status|(?:bid )?due date|deadline|evaluation date|scheduled date|last updated|dates|timeline|change orders?|pdf|links?|preliminary notice)(?: for (?:it|this|that))?)$/i.test(target)) return '';
  return target.replace(/\s+(?:bid|job|project|proposal|estimate)(?:\s+in\b.*|\s+status)?$/i, '')
    .replace(/\s+in\s+[^,]+$/i, '').trim().slice(0, 250);
}

// The Desk's proposal flow, as Jose explains it. Stages and hand-offs are from the Desk (ghl-job.js, jarvis-desk-actions.js):
// confirming a generate moves the job to Generate Proposal (a change order to Generate CO) and posts the Make webhook;
// Make builds the .docx and posts it in Slack. Sending to the GC (Proposal Sent, CO Sent) stays a Desk button.
export const FLOW_TEXT = "Here's how it goes. A new lead starts at New Lead, and once you've talked to the GC it moves to Contacted. " +
  "Then I start the estimate, which kicks off the takeoff and the cost sheet, and I can fill the cost sheet from the Auto Estimate. " +
  "When the scope and total are ready, tell me to generate the proposal. I'll read back what I'm about to write, and after you confirm, " +
  "it moves to Generate Proposal and Make builds the document and posts it in Slack for review. I never send it to the GC. " +
  "You review it, then send it from the Desk, which moves it to Proposal Sent. Change orders work the same way, ending at Generate CO.";
const flowQuestion = /\b(?:(?:how|what)\b[^?.!]*\b(?:generat(?:e|es|ing|ed)|build(?:s|ing)?|send(?:s|ing)?)\b[^?.!]*\b(?:proposals?|cos?|change[- ]orders?)\b|(?:proposal|estimating|estimate|desk)\s+(?:flow|process|workflow)|walk me through[^?.!]*\b(?:proposals?|estimat\w*|leads?|change[- ]orders?)\b|what happens (?:after|when)[^?.!]*\b(?:generat\w*|proposals?)\b)/i;
// "what's next on <job ID, company or address>": a Desk question when it names a job, never a mailbox search.
// Not matched: "what's next on my calendar / today / the schedule", which name no job.
const nextOn = /^(?:(?:hey|hi|hello|yo|ok(?:ay)?)[,\s]+)*(?:jose[,\s]+)?(?:please\s+)?(?:what(?:'s| is)? next|what now|what should (?:i|we) do|next step)\s+(?:on|for|with|about)\s+(?!(?:(?:the|our|this)\s+)?(?:my|your|me|us|it|this|that|today|tomorrow|tonight|now|later|day|week|calendar|schedule|agenda|list|to-?do|tasks?)\b)(?:the\s+|our\s+)?(\S.*?)\s*[.?!]*$/i;
// A HighLevel-style record ID: one long token with both letters and digits ("aB3dE5fG7hI9jK1lM2nO"), never a company name.
export const looksLikeJobId = value => /^(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{16,64}$/.test(String(value || '').trim());
const nextWords = /\b(?:what(?:'s| is)? next|what now|what should (?:i|we)|what do (?:i|we) do|where do we go from here|next step)\b/i;

// What comes after each Desk stage. Static, so it can never claim something the Desk did not say.
export function nextStep(stage) {
  const s = String(stage || '').trim().toLowerCase();
  if (s === 'new lead') return "Next is reaching out to the GC. Tell me once you've talked to them and I'll mark it Contacted, or say start the estimate to begin the takeoff.";
  if (s === 'contacted') return 'Next is the estimate. Say start the estimate and I will kick off the takeoff and cost sheet.';
  if (s === 'proposal in progress') return "Once the Auto Estimate has no open questions and the cost sheet is filled, say generate the proposal. I'll read it back first.";
  if (s === 'generate proposal') return "The proposal is with Make, and it should be posted in Slack for review. If you need a fresh one, say regenerate the proposal. Sending it is done from the Desk.";
  if (['proposal sent', 'in negotiation', 'pending decision'].includes(s)) return "It's out with the GC. Follow up from the Desk, or say regenerate the proposal if you need a revision.";
  if (['job awarded', 'accepted', 'work in progress'].includes(s)) return "It's won. If the scope changes, I can draft a change order.";
  if (s === 'customer requested') return 'Tell me what changed, then say start the estimate on the change order.';
  if (s === 'co in progress') return 'Fill the cost sheet, then say generate the CO and I will read it back first.';
  if (s === 'generate co') return 'The CO is with Make, and it should be posted in Slack for review. Sending it is done from the Desk.';
  if (s === 'co sent') return "It's with the customer.";
  return '';
}

export function deskRequest(prompt, previous, state) {
  const request = deskRequestFor(prompt, previous, state);
  if (request?.view && nextWords.test(prompt)) request.next = true;
  return request;
}

function deskRequestFor(prompt, previous, state) {
  const t = prompt.trim().replace(/[‘’]/g, "'");
  if (isCountQuestion(t)) return null;
  // A new request ("pull all active jobs", "look on the dispatch board") does not inherit the job or the query from the last one,
  // and a lookup that already came back empty is not repeated by a later turn that names nothing.
  const fresh = isNewRequest(t) && Boolean(parseLookup(t).list || /\b(?:all|every|awarded|active)\s+(?:the\s+)?(?:\w+\s+)?(?:jobs?|bids?|proposals?|change[- ]orders?)\b/i.test(t));
  const carry = fresh ? null : state;
  if (isDispatchQuestion(t)) return null;
  const intent = detectIntent(t);
  if (outsideDesk.test(t) || intent === 'texts' || /^(?:\/|(?:ask|delegate to)\s)/i.test(t)) return null;
  if (/^(?:confirm|confirmed|cancel|yes|no|do it|go ahead)[.!?]*$/i.test(t)) return null;
  if (flowQuestion.test(t) && !addressIn(t) && !WRITE_INTENTS.includes(intent)) return { flow: true };
  if (intent === 'ai' || (WRITE_INTENTS.includes(intent) && !readOpen.test(t))) return null;
  if (followUpIntent(t, state)) return null;
  const address = addressIn(t);
  const prior = state?.view || (!outsideDesk.test(previous) && (deskWords.test(previous) || address) ? viewFor(previous) : null);
  const requestedView = viewFor(t);
  if (/^(?:please )?(?:list|show(?: me)?) (?:all |our |the )?(?:desk )?(?:jobs|bids|change[- ]orders)[.!?]*$/i.test(t)) {
    return { view: /orders/i.test(t) ? 'list_change_orders' : 'list_jobs' };
  }
  const writing = mutation.test(t);
  const addressed = Boolean(address && (prior || deskWords.test(t) || intent === 'lookup' || /^\d|^it(?:'s| is)/i.test(t)));
  const namedStatus = /^(?:where are we on|check on|what(?:'s| is) (?:the )?status (?:of|on))\s+\S/i.test(t)
    && !/\b(?:netlify|make(?:.com)?|groq|metrics|dashboard|deployments?|automation|system|pipeline health|highlevel)\b/i.test(t);
  const clarifyingName = carry && !carry.jobId && !carry.missing && !/^(?:the )?(?:most recent|latest|newest|last)\b/i.test(t) && /^(?:the )?[\p{L}\p{N}][\p{L}\p{N} &.'_-]{1,60}$/u.test(t)
    && !/^(?:this|that)(?: one)?$/i.test(t) && !isReferent(t) && !choiceIn(t);
  const nextTarget = nextOn.exec(t)?.[1]?.replace(/^(?:job|opportunity)\s+(?:id\s*)?[: ]*/i, '').replace(/\s+(?:job|bid|project|proposal|estimate)$/i, '').trim().slice(0, 250) || '';
  const relevant = Boolean(nextTarget) || addressed || Boolean(address && nextWords.test(t)) || namedStatus || clarifyingName || requestedView === 'prelim' || deskWords.test(t) || (state && (followUp.test(t) || choiceIn(t) || isReferent(t))) || (prior && requestedView);
  if (!relevant) return null;
  if (writing) return { unsupported: true };
  const next = /^\s*(?:next(?: page)?|more results)[.!?]*\s*$/i.test(t);
  if (next && state?.hasMore) return { view: state.view, ...(state.jobId ? { jobId: state.jobId } : state.query ? { query: state.query } : {}), offset: state.offset + 5 };
  const picked = choiceIn(t);
  if (picked && state?.choices?.[picked - 1]) return { view: prior?.startsWith('list_') ? 'status' : prior, jobId: state.choices[picked - 1], ...(state.next ? { next: true } : {}) };
  const explicitId = /\b(?:job|opportunity) ID[ :]+([\w-]{1,64})\b/i.exec(t)?.[1];
  if (nextTarget && !explicitId && looksLikeJobId(nextTarget)) return { view: requestedView || 'status', jobId: nextTarget, next: true };
  const query = address || nextTarget || projectIn(t) || (clarifyingName && !requestedView ? t.replace(/^the /i, '') : '');
  let view = requestedView || prior || 'status';
  // A named bid/proposal can be the subject of a status question.
  if (!requestedView && !address && !state) view = 'status';
  if (explicitId) return { view, jobId: explicitId };
  if (query) return { view, query };
  if (carry?.jobId) return { view, jobId: carry.jobId };
  if (carry?.choices?.length) return { choicesPending: true, state: carry };
  if (isReferent(t)) return { noFocus: true, state: carry };
  // After a miss the old query is not reused: the caller has to name something new.
  if (carry?.query && !carry.choices?.length && !carry.missing) return { view, query: carry.query };
  return { view };
}

// A change order hangs off a won job: the HighLevel status is won, or the Desk stage is one of the awarded stages.
// Same stage list the Desk enforces on draft_change_order (jarvis-desk-actions WON). The Desk still has the last word at preview.
export const AWARDED_STAGES = ['job awarded', 'accepted', 'work in progress', 'job completed'];
const factOf = (facts, label) => String(facts?.find(row => row.label === label)?.value ?? '').trim().toLowerCase();
export const isAwarded = facts => factOf(facts, 'Opportunity status') === 'won' || AWARDED_STAGES.includes(factOf(facts, 'Current Desk stage'));

export async function deskRead(args, ctx) {
  const { choices, ...result } = await deskReadOnce(args, ctx);
  if (args.eligible !== 'change_order' || !choices) return result;
  // A change order is only for a won job, so a list of records at the address is narrowed to those before asking.
  const jobs = choices.rows.filter(row => row.kind === 'Job');
  if (choices.complete) {
    const reads = await Promise.all(jobs.map(async row => ({ row, read: await deskReadOnce({ view: 'status', jobId: row.id }, ctx) })));
    const won = reads.filter(item => item.read.verified && isAwarded(item.read.facts));
    if (won.length === 1) return won[0].read;
    if (!won.length) return { answer: 'I found ' + choices.rows.length + ' Desk ' + (choices.rows.length === 1 ? 'record' : 'records') + ' for ' + (args.query || 'that') + ', but none is a won job. Change orders need a won job (Job Awarded through Job Completed), so I didn\'t create anything.',
      state: { ...result.state, choices: undefined, missing: true }, reason: 'no_eligible' };
    return listChoices(won.map(item => item.row), 'Which won job do you mean? Reply with the number.', result.state, false);
  }
  return result;
}

function listChoices(rows, heading, state, hasMore) {
  const lines = rows.map((row, i) => (i + 1) + '. ' + [row.name, row.project, row.kind, row.company].filter(Boolean).join(' · '));
  return { answer: heading + '\n' + lines.join('\n') + (hasMore ? '\nSay “next page” for more matches.' : ''), state: { ...state, choices: rows.map(row => row.id), hasMore } };
}

async function deskReadOnce(args, { env, fetchImpl, actor, signal, capabilities, editor = false }) {
  const state = { view: args.view, ...(args.query ? { query: args.query } : {}), ...(args.next ? { next: true } : {}), offset: args.offset || 0 };
  if (args.unsupported) return { answer: "That one's better done in the Estimating Desk itself. " + (capabilities ? capabilityAnswer(capabilities.env, capabilities.access) : ''), state: null, reason: 'unsupported' };
  if (args.flow) return { answer: FLOW_TEXT, state: null };
  if (!actor) return { answer: 'Desk access is not configured for this browser sign-in.', state: null };
  if (args.noFocus) return { answer: "I don't have a job in focus yet. Give me the street address or pick one from the list.", state: args.state ?? null };
  if (args.choicesPending) return { answer: 'Which Desk record do you mean? Reply with its number or give me a more specific job name.', state: args.state };
  if (!args.query && !args.jobId && !args.view.startsWith('list_')) return { answer: 'Which job? Give me the name or street address.', state };
  const pinnedState = { ...state, ...(args.jobId ? { jobId: args.jobId } : {}) };
  const failed = (answer, code) => {
    console.info('Jose Desk lookup failed', { reason: code });
    return { answer, state: pinnedState, reason: classifyFailure({ code }) };
  };
  let base;
  try {
    base = new URL(env.ESTIMATING_URL);
    if (base.protocol !== 'https:' || base.username || base.password || !env.ESTIMATING_ACTION_KEY?.trim()) throw new Error();
  } catch {
    return failed('The Desk connection is missing or invalid in MCP. Check ESTIMATING_URL and ESTIMATING_ACTION_KEY.', 'bridge_config');
  }
  try {
    const response = await fetchImpl(new URL('/.netlify/functions/jarvis-actions', base), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-jarvis-action-key': env.ESTIMATING_ACTION_KEY },
      body: JSON.stringify({ action: 'read_job', actor, ...(editor && { editor: true }), args: Object.fromEntries(Object.entries(args).filter(([name]) => !['next', 'flow', 'eligible'].includes(name))) }), redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(10500), ...(signal ? [signal] : [])]),
    });
    if (response.status === 403) return { answer: 'This sign-in does not have Estimating Desk access.', state: null, reason: 'denied' };
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      const messages = {
        access_store: 'The Desk could not read its access list. Check the Desk’s BLOBS_SITE_ID and BLOBS_TOKEN and confirm its access list is initialized.',
        access_timeout: 'The Desk access check timed out. I could not verify access.',
        highlevel_config: 'The Desk is missing its GHL_PIT_TOKEN.',
        highlevel_auth: 'HighLevel rejected the Desk credential. Check its opportunity and location access.',
        highlevel_unavailable: 'HighLevel returned an error while the Desk was reading the record.',
        lookup_timeout: 'The Estimating Desk lookup timed out. I could not verify the record.',
        search_limit: 'The Desk search exceeded its page limit. If you have the HighLevel opportunity ID, try “job ID” followed by that ID.',
        invalid_lookup: 'The Desk could not use that lookup. Try a job name or street address.',
        lookup_failed: 'The Desk encountered an error reading that record. I could not verify it.',
      };
      if (Object.hasOwn(messages, body?.code)) return failed(messages[body.code], body.code);
      if (response.status === 401) return failed('The Desk rejected the connection key. Check that MCP’s ESTIMATING_ACTION_KEY matches the Desk’s JARVIS_ACTION_KEY.', 'bridge_key');
      if ([400, 404, 405, 422].includes(response.status)) return failed('The configured Desk did not accept the lookup. Check ESTIMATING_URL and deploy the updated Desk patch before MCP.', 'bridge_version');
      throw new Error();
    }
    const result = await response.json();
    if (result.missing) return { answer: 'I searched the Estimating Desk for ' + (args.query || 'that') + ' and found no matching record. Give me the street address or another spelling, or ask for the awarded jobs.', state: { ...state, missing: true }, reason: 'no_results' };
    const choices = result.matches || result.page;
    if (choices?.length) {
      const hasMore = result.total > state.offset + choices.length;
      const listed = listChoices(choices, result.page ? 'Select a Desk record by number.' : 'Which Desk record do you mean? Reply with the number.', state, hasMore);
      // rows travel with the answer so deskRead can narrow them; it strips this before returning.
      return result.matches ? { ...listed, choices: { rows: choices, complete: !hasMore && state.offset === 0 } } : listed;
    }
    if (choices) return { answer: 'There are no more matching Desk records on this page.', state };
    if (!result.job?.id || !Array.isArray(result.facts)) throw new Error();
    const hasMore = result.total > state.offset + 5;
    const stageNow = result.facts.find(row => row.label === 'Current Desk stage')?.value;
    const answer = [result.job.name, ...result.facts.map(row => row.label + ': ' + (row.value ?? 'No verified value') + ' (' + row.source + ')'),
      ...(args.next && args.view === 'status' ? [nextStep(stageNow) || (stageNow ? 'The Desk has no suggested next step for ' + stageNow + '. Check the record in the Desk.' : 'The Desk did not give a stage for this record, so I cannot suggest a next step.')] : []),
      ...(hasMore ? ['Say “next page” for more change orders.'] : [])].join('\n');
    const links = (result.links || []).filter(link => {
      try { const url = new URL(link.url); return url.protocol === 'https:' && !url.username && !url.password && typeof link.label === 'string'; }
      catch { return false; }
    }).slice(0, 8);
    let item = (args.view === 'form' ? result.form : result.item) ?? null;
    let editorVerified = false;
    if (['item', 'form'].includes(args.view) && item && item.id === result.job.id) {
      let deskUrl = null;
      try {
        const target = new URL(env.ESTIMATING_URL);
        if (target.protocol === 'https:' && !target.username && !target.password) {
          target.pathname = '/'; target.search = '';
          target.hash = new URLSearchParams({ job: item.id, kind: item.kind }).toString();
          deskUrl = target.href;
        }
      } catch { /* No trusted Desk address. */ }
      const safe = safeItemText(item);
      // The Desk computes allowed actions for this actor. Never return editable
      // text to a read-only operator or through the ordinary model read.
      if (editor && result.editable === true && args.view === 'item' && item.allowed?.some(a => ['save_proposal','write_bid','describe_change_order','quick_price'].includes(a))) {
        editorVerified = true;
        for (const key of ['scopes','exclusions','request']) if (Object.hasOwn(item, key)) safe[key] = editorText(item[key]);
      }
      item = { ...safe, deskUrl };
    } else if (['item', 'form'].includes(args.view)) item = null;
    return { ...(editor && { editorVerified }), answer: ['item', 'form'].includes(args.view) ? safeItemText(answer) : answer, links, verified: true,
      facts: ['item', 'form'].includes(args.view) ? safeItemText(result.facts) : result.facts, ...(args.view === 'form' ? { form: item } : {}),
      ...(args.view === 'item' ? { item } : {}),
      state: { ...state, jobId: result.job.id, hasMore } };
  } catch (error) {
    if (error.name === 'TimeoutError') return failed('The Estimating Desk lookup timed out. I could not verify the record.', 'bridge_timeout');
    return failed('The Estimating Desk lookup is unavailable right now. I could not verify the record.', 'bridge_unavailable');
  }
}
