// jose_chat: send Jose a message in plain words and get his reply. READ ONLY, enforced by what this file can reach.
//
// It reuses the path Call A2Z already takes for a turn: routeTurn (capability questions, awarded lists, text checks), deskRequest and
// readDeskGuarded (Estimating Desk reads, job search fallback), and askVoice (the approved reasoning provider answering from the
// operating report; it has no tools and cannot act). Nothing new is called and no new LLM provider is added.
//
// What makes it read only: this module never calls a Desk write (no createOpportunity, deskAction or joseDesk; a test checks the source). The only Desk request it can
// reach is deskRead's `read_job`. A request to change something gets a plain-words read-back and the two-step instruction, never an action.
// Email: it can write a draft and change it (email-draft-chat.mjs), which only returns text. Saving is the client's next step with a draft
// tool, after the user says so. The voice email path in routeTurn, which can save, is blocked before routeTurn runs.
import { withBackupKeys } from './groq-vault.mjs';
import { randomUUID } from 'node:crypto';
import { detectIntent, WRITE_INTENTS } from './jose-desk.mjs';
import { deskRequest } from './jose-desk-read.mjs';
import { isEmailDraftStart, capabilityAnswer } from './jose-task.mjs';
import { contactsFor, readDeskGuarded, routeTurn } from './jose-router.mjs';
import { asksToSave, filesEmail, draftKey, draftTurn, startsDraft } from './email-draft-chat.mjs';
import { openJarvisStore } from './jarvis-store.mjs';
import { noteQuestion, routineAnswer, routineCommand, runRoutineCommand } from './jose-routines.mjs';
import { citeMemory, looksSecret, memoryData, memoryLine, MEMORY_RULE, rememberRequest } from './shared-memory.mjs';
import { asHistory, asksClear, asksPast, clearThreads, followsUp, pastText, pointsBack, readThread, saveTurn } from './jose-thread.mjs';
import { createLookupCache, scopeOf } from './lookup-cache.mjs';
import { ExposedError } from './http.mjs';

export const MAX_MESSAGE = 2000;
export const MAX_REPLY = 8000;
export const TIMEOUT_MS = 25000;
export const RATE_LIMIT = 20; // messages per caller per minute, per server instance
const ID = /^[\w-]{1,64}$/;
const cache = createLookupCache();
const windows = new Map();

const WRITE_TOOL = { ai: ['have the AI write the bid', 'use_ai_bid'], bid: ['write the bid', 'write_bid'], lead: ['create a new lead', 'create_opportunity'], change: ['draft a change order', 'draft_change_order'],
  describe: ['write the change order description', 'describe_change_order'], proposal: ['start the estimate', 'start_proposal'],
  fill: ['fill the cost sheet', 'fill_cost_sheet'], generate: ['generate the proposal or change order', 'generate_proposal'],
  stage: ['move the job to another stage', 'move_stage'] };
const CONFIRM_ONLY = /^\s*(?:ok(?:ay)?[,\s]+)?(?:confirm(?:ed)?|yes|yep|yeah|do it|go ahead|approved?)[\s.!?]*$/i;

function limited(caller) {
  const now = Date.now();
  const recent = (windows.get(caller) || []).filter(at => now - at < 60000);
  if (recent.length >= RATE_LIMIT) throw new ExposedError('Too many messages to Jose. Wait a minute and try again.');
  recent.push(now);
  windows.set(caller, recent);
  if (windows.size > 500) for (const [key, list] of windows) if (!list.some(at => now - at < 60000)) windows.delete(key);
}

// The refusal. It says what was asked in plain words and how to do it properly. It never runs anything.
export function writeRefusal(text, intent, { writesOn }) {
  const asked = String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
  if (intent === 'send' || !WRITE_TOOL[intent]) {
    return { reply: 'I did not do that. You asked: "' + asked + '". I never send anything to a GC, never send email or texts, and cannot read Slack. Sending is done from the Desk.',
      writeRefused: true, suggestedTool: null };
  }
  const [label, action] = WRITE_TOOL[intent];
  if (intent === 'ai' && writesOn) {
    return { reply: 'I did not start it from this message. To have the AI write the bid: I find the job, run jose_ai_bid with action start and the scope you gave, run it again with action read in about a minute, read you the price and questions, ' +
      'and only after you say use it do I save it with jose_desk_preview and jose_desk_confirm (action use_ai_bid).', writeRefused: true, suggestedTool: 'jose_ai_bid', suggestedAction: 'start' };
  }
  return { reply: 'I did not do that and nothing was written. You asked me to ' + label + ' ("' + asked + '"). Chat messages never change the Desk. ' +
    (writesOn
      ? 'To do it: I run jose_desk_preview with action ' + action + ', read the exact change back to you (job, change, price, blank fields), and only after you say confirm do I run jose_desk_confirm.'
      : 'Desk writes are turned off on this connection (MCP_DESK_WRITE), so this has to be done in the Desk itself.'),
  writeRefused: true, suggestedTool: writesOn ? 'jose_desk_preview' : null, suggestedAction: writesOn ? action : null };
}

// Write or change an email draft. null when the message is not about one.
async function emailDraft(text, { env, fetchImpl, openStore, actor, signal, mail, conversationId, access }) {
  if (!mail) return null;
  if (!mail.allowed) return startsDraft(text) ? { reply: 'Mail is off for this sign-in, so I cannot draft email. Ask an admin to turn on "Their mailbox" for you in People. Your key stays the same.', writeRefused: true } : null;
  // Asked to save a draft, and there is none here: ask, instead of an answer that knows nothing about drafts.
  const none = () => (asksToSave(text) || filesEmail(text) || /^\s*(?:please\s+)?save(?: it| that| this)?(?:\s+please)?[.!\s]*$/i.test(text) ? { reply: 'I have no open email draft in this chat. Do you mean an A2Z email? Tell me who it is to and what to say, and I will write the draft.' } : null);
  if (!conversationId.open && !startsDraft(text)) return none(); // a first message cannot be about a draft that is already open
  const out = await draftTurn(text, { env, fetchImpl, openStore: openStore || (() => openJarvisStore(env)), key: draftKey('jose_chat', mail.owner, conversationId.id), mailbox: mail.mailbox, senderName: mail.senderName,
    contacts: address => contactsFor({ env, fetchImpl, openStore, signal, cache, user: actor, scope: scopeOf(access), access: { ...access, mailbox: true } }, address) });
  if (!out) return none();
  const { reply, draft, replyToId, ready } = out;
  if (!ready) return { reply, ...(draft && { emailDraft: draft }) };
  if (!mail.tool) return { reply: reply + '\n\nSaving drafts is not set up on this server, so copy it into your email.', emailDraft: draft };
  const { cc, ...rest } = draft;
  return { reply, emailDraft: draft, suggestedTool: mail.tool,
    suggestedArgs: { ...rest, ...(cc && { cc }), ...(mail.tool === 'email_create_draft' ? (replyToId ? { replyToId } : {}) : { id: randomUUID() }) } };
}

// "Remember ...": this tool is read only, so it hands the client the exact memory_add call.
function rememberReply(wanted, memory) {
  if (!memory) return { reply: 'This sign-in has no memory access, so nothing was saved.', writeRefused: true };
  if (looksSecret(wanted.text)) return { reply: 'I do not store passwords, keys, card or ID numbers. Nothing was saved.', writeRefused: true };
  if (wanted.scope === 'team' && !memory.team) return { reply: 'Only an administrator can save something for the whole team. Nothing was saved. Say "remember that ..." to keep it just for you.', writeRefused: true };
  if (wanted.scope === 'me' && !memory.person) return { reply: 'This key does not name a person, so I cannot keep something just for you. Nothing was saved. Use your own key.', writeRefused: true };
  return { reply: (wanted.scope === 'team' ? 'For the whole team' : 'Just for you') + ', I will remember: "' + wanted.text + '".', suggestedTool: 'memory_add', suggestedArgs: { ...wanted, source: 'jose' } };
}

async function answer(text, { env, fetchImpl, openStore, actor, jobId, signal, ask, mailbox, mail, conversationId, routines, memory }) {
  fetchImpl = withBackupKeys(fetchImpl, { env, openStore });
  // mailbox=false for a person: Jose's mail paths read the default mailbox, which is not theirs.
  const access = { admin: true, mailbox: mailbox !== false && Boolean(env.MCP_MAIL_TOKEN) };
  const writesOn = env.MCP_DESK_WRITE === 'on' && Boolean(env.ESTIMATING_URL && env.ESTIMATING_ACTION_KEY);
  const storeOf = openStore || (() => openJarvisStore(env));
  if (routineCommand(text)) {
    if (!routines) return { reply: 'Routines belong to one person. Sign in with your own key to use them.' };
    try { return await runRoutineCommand(text, { store: await storeOf(), userId: routines.userId }); }
    catch { throw new ExposedError('I could not reach your saved routines. Try again in a moment.'); }
  }
  const drafted = await emailDraft(text, { env, fetchImpl, openStore, actor, signal, mail, conversationId, access });
  if (drafted) return drafted;
  const wanted = rememberRequest(text);
  if (wanted) return rememberReply(wanted, memory);
  // This person's memory, opened once. null for a shared key, for a person who turned personal settings off, or when storage is down.
  const shared = memory ? await Promise.resolve().then(memory.open).catch(() => null) : null;
  const chats = shared?.personId && await shared.enabled().catch(() => false) ? shared : null;
  if (asksClear(text) || asksPast(text)) {
    if (!shared?.personId) return { reply: 'Saved chats belong to one person. Sign in with your own key to use them.' };
    try {
      if (asksPast(text)) return { reply: await pastText(shared.store, shared.personId) };
      await clearThreads(shared.store, shared.personId);
      return { reply: 'Done. I forgot our past chats. Things you asked me to remember are still saved.' };
    } catch { throw new ExposedError('I could not reach your saved chats. Try again in a moment.'); }
  }
  const thread = chats ? await readThread(chats.store, chats.personId, conversationId.id, text).catch(() => null) : null;
  // Trouble with saving never costs the person their answer.
  const keep = async (out, more = {}) => { if (chats) await saveTurn(chats.store, chats.personId, conversationId.id, { question: text, answer: out.reply, jobId: out.jobId, ...more }).catch(() => {}); return out; };
  if (CONFIRM_ONLY.test(text)) return { reply: 'Nothing is waiting on a confirm in this chat message. Confirming happens through jose_desk_confirm, only after jose_desk_preview showed the change and you said confirm.', writeRefused: true };
  if (isEmailDraftStart(text)) return { reply: 'I do not draft or send email from this tool. Use the mailbox tools for drafts. I never send email or texts.', writeRefused: true };

  const deps = { env, fetchImpl, signal, cache, user: actor, scope: scopeOf(access), access, session: {}, operator: actor, text, now: Date.now(),
    mailbox: async () => { if (!access.mailbox) throw new ExposedError('Mailbox access is not enabled here.'); return null; } };
  const route = await routeTurn(text, deps);
  if (route?.answer !== undefined) return access.mailbox ? { reply: route.answer } : keep({ reply: route.answer }); // it may be mail

  const request = route?.rewrite || text;
  // What this person and the team asked us to remember. Memory trouble never blocks an answer.
  const remembered = shared ? await shared.recall(request).catch(() => []) : [];
  signal.throwIfAborted();
  const intent = detectIntent(request);
  const job = jobId || (thread?.jobId && pointsBack(text) ? thread.jobId : null); // "when is it due?" is about the job just read
  const lookup = route?.skipDesk ? null : deskRequest(request, '', job ? { jobId: job } : null);
  if (lookup && !lookup.unsupported) {
    const { result } = await readDeskGuarded(lookup, deps, null, deps.now);
    return keep({ reply: (route?.note ? route.note + ' ' : '') + result.answer + (remembered.length ? '\n\n' + memoryLine(remembered) : ''), verified: Boolean(result.verified), jobId: result.state?.jobId || (lookup.query ? jobId : job) || null,
      choices: result.state?.choices || null, links: result.links || [], ...(result.reason ? { reason: result.reason } : {}) });
  }
  if (WRITE_INTENTS.includes(intent) || lookup?.unsupported) return writeRefusal(request, intent, { writesOn });

  // Free-form question: the approved reasoning provider answers from the operating report. It has no tools.
  const { reasoningProviders } = await import('./voice/providers.mjs');
  if (!ask && (!reasoningProviders(env).length || (env.MCP_KEY || '').length < 16)) {
    throw new ExposedError('Free-form chat is not set up on this server (no approved reasoning provider). Desk lookups still work: ask about a job by address or name.');
  }
  // The second time one person asks the same kind of question it becomes a routine, and later asks need no model (jose-routines.mjs).
  // Trouble with routines is never shown: the question is answered the normal way.
  const person = routines && !jobId && !route?.rewrite && !followsUp(text) ? await Promise.resolve().then(storeOf).then(store => ({ store, userId: routines.userId }), () => null) : null;
  // A saved program cannot take a remembered point into account, so then the question goes the normal way.
  if (person && !remembered.length) {
    const saved = await routineAnswer(request, { ...person, ctx: { ...routines.ctx, env, fetchImpl, openStore, signal }, canBuild: reasoningProviders(env).some(([name]) => name === 'groq') }).catch(() => null);
    signal.throwIfAborted();
    if (saved) return keep(saved);
  }
  const personal = shared ? shared.personal().catch(() => '') : '';
  const run = ask || (await import('./voice/brain.mjs')).askVoice;
  const result = await run({ env, signal, fetchImpl, openStore, personal, beforeReasoning: async () => signal.throwIfAborted() }, request, asHistory(thread?.turns || []), (followsUp(text) && thread?.preset) || 'mtd',
    { source: route?.source, capabilities: capabilityAnswer(env, access), ...(remembered.length && { remembered: memoryData(remembered), memoryRule: MEMORY_RULE }) })
    .catch(error => { throw error?.status === 429 && error.retryAfter ? new ExposedError(error.message) : error; });
  if (!result?.answer) throw new ExposedError('Jose did not return an answer. Nothing was written.');
  if (person) await noteQuestion(request, person).catch(() => {});
  const cited = citeMemory(result.answer, remembered);
  return keep({ reply: cited.text, ...(cited.used.length && { memoryUsed: cited.used.map(item => item.id) }) }, { preset: result.preset });
}

export async function joseChat(args, { env, fetchImpl, openStore, actor, caller = 'anonymous', timeoutMs = TIMEOUT_MS, ask, mailbox, mail, routines, memory } = {}) {
  const started = performance.now();
  let status = 'ok';
  try {
    if (typeof args.message !== 'string') throw new RangeError('message is required.');
    const text = args.message.trim();
    if (!text) throw new RangeError('message is empty.');
    if (args.message.length > MAX_MESSAGE) throw new RangeError('message is too long (2000 characters at most).');
    for (const name of ['conversationId', 'jobId']) if (args[name] !== undefined && (typeof args[name] !== 'string' || !ID.test(args[name]))) throw new RangeError(name + ' must be 1 to 64 letters, digits, dashes or underscores.');
    limited(caller);
    const conversationId = args.conversationId || randomUUID();
    const signal = AbortSignal.timeout(timeoutMs);
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new ExposedError('Jose did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds. Nothing was written. Try again.')), timeoutMs); });
    let out;
    try { out = await Promise.race([answer(text, { env, fetchImpl, openStore, actor, jobId: args.jobId, signal, ask, mailbox, mail, conversationId: { id: conversationId, open: Boolean(args.conversationId) }, routines, memory }), late]); }
    catch (error) {
      if (error instanceof ExposedError || error instanceof RangeError) throw error;
      if (signal.aborted) throw new ExposedError('Jose did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds. Nothing was written. Try again.');
      throw error;
    } finally { clearTimeout(timer); }
    const reply = String(out.reply).slice(0, MAX_REPLY);
    return { ...out, reply, truncated: String(out.reply).length > MAX_REPLY, conversationId, pending: false };
  } catch (error) {
    status = error instanceof RangeError ? 'invalid' : error instanceof ExposedError ? 'refused' : 'error';
    throw error;
  } finally {
    // Tool, status and duration only. The message and the reply are never logged.
    console.info(JSON.stringify({ tool: 'jose_chat', status, ms: Math.round(performance.now() - started) }));
  }
}
