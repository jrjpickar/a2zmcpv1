import { createHash } from 'node:crypto';
import { withBackupKeys } from './lib/groq-vault.mjs';
import { identityRefusal, resolveActor, sharedKeyAllowed, slackAdmins } from './lib/users.mjs';
import { addressIn, deskRequest, projectIn } from './lib/jose-desk-read.mjs';
import { accessDirectory, donutKey, marketplaceIdentity, verifiedDashboardAccess, slackMailbox } from './lib/dashboard-auth.mjs';
import { json } from './lib/http.mjs';
import { signInMailbox } from './lib/caller-mailbox.mjs';
import { isMailRead } from './lib/jose-mail-read.mjs';
import { personalTextFor } from './lib/shared-memory.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';
import { askVoice, warmVoiceInstructions } from './lib/voice/brain.mjs';
import { createSpeechStream, isNoiseTranscript, readBody, reason, reasoningProviders, speechModes, synthesize, synthesizeStream, transcribe, ttsConfig, ttsStreaming, voicePass } from './lib/voice/providers.mjs';
import { detectIntent, EXTRACT_INSTRUCTION, followUpIntent, joseDesk } from './lib/jose-desk.mjs';
import { memoryRequest, memoryTurn, RECALL_RULE, recallFor } from './lib/voice/person-memory.mjs';
import { identityAnswer, identityRequest } from './lib/voice/identity.mjs';
import { charge, digest, fault, issueKey, limit, linkedIdentity, nonce, origin, safeEqual, signFrameLaunch, signLaunch, signDashboardLaunch, stateStore, update } from './lib/voice/state.mjs';
import { completeness, joinFragments } from '../../public/voice-endpoint.mjs';
import { capabilityAnswer, continuesDraft, isEmailDraftStart, isNewRequest, newEmailTask, TASK_MS } from './lib/jose-task.mjs';
import { readDeskGuarded, routeTurn, taskAfterDesk } from './lib/jose-router.mjs';
import { diagnostics } from './lib/jose-diagnostics.mjs';
import { isBidTalk } from './lib/jose-bid.mjs';
import { addTrace, maskReply, avoidRepeat, heardKey, recordCall, repeatsCaller } from './lib/jose-learning.mjs';
import { createLookupCache, scopeOf, wantsFresh } from './lib/lookup-cache.mjs';

const SPEECH_MS = 40000;
const running = new Map();
// Shared by every call on this instance. Keys carry the user, permission scope, source and query, so entries never cross people.
export const lookupCache = createLookupCache();
const maxAudio = 44 + 16000 * 2 * 12;
// An email request the caller talked over ("Write an email for me" ... "for Art Junior") still counts for this long.
const UNANSWERED_MS = 20000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const presets = ['today', 'wtd', 'mtd', '30d', 'ytd'];
const invalidSession = () => fault(401, 'Voice session expired or ended. Reconnect to continue.');

function launchIdentity(env, token, directory) {
  const match = typeof token === 'string' && /^([\w-]{1,1024})\.([\w-]{43})$/.exec(token);
  if (!match) throw invalidSession();
  let launch;
  try { launch = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); } catch { throw invalidSession(); }
  if (launch?.dashboard) {
    const owner = launch.dashboard.donut === true;
    const key = owner ? donutKey(env) : env.DASHBOARD_KEY;
    if (!key || key.length < 16 || !safeEqual(Buffer.from(match[2], 'base64url'), signDashboardLaunch(env, match[1], owner)) ||
        launch.origin !== origin(env) || !Number.isSafeInteger(launch.issuedAt) || !Number.isSafeInteger(launch.expires) ||
        launch.expires <= Date.now() || launch.expires - launch.issuedAt !== 120000 || !/^[a-f0-9]{64}$/.test(launch.id)) throw invalidSession();
    const slackUserId = launch.dashboard.slackUserId;
    if (slackUserId && (!slackAdmins(directory, env).includes(slackUserId) || (directory.userBySlack(slackUserId)?.accessRevokedAt || 0) > launch.issuedAt)) throw invalidSession();
    if (!owner && !slackUserId && !sharedKeyAllowed(directory, env)) throw invalidSession();
    return { identity: { admin: true, mailbox: slackMailbox(slackUserId, directory, env), ...(owner && { donut: true }), ...(slackUserId && { slackUserId }) }, launchId: launch.id };
  }
  const framed = Boolean(launch?.ghl);
  if (!launch || (framed ? (env.GHL_SESSION_SECRET?.length || 0) < 32 : !env.SLACK_SIGNING_SECRET) ||
      !safeEqual(Buffer.from(match[2], 'base64url'), (framed ? signFrameLaunch : signLaunch)(env, match[1]))) throw invalidSession();
  if (launch.expires <= Date.now() || !Number.isSafeInteger(launch.expires) || !/^[a-f0-9]{64}$/.test(launch.id)) throw invalidSession();
  if (framed && launch.origin !== origin(env)) throw invalidSession();
  const identity = framed ? marketplaceIdentity(launch.ghl, env, directory) : linkedIdentity(env, launch.slackId, directory);
  const revoked = directory?.userByGhl(identity?.userId)?.accessRevokedAt || 0;
  if (!identity || (revoked && (!Number.isSafeInteger(launch.issuedAt) || revoked > launch.issuedAt))) throw invalidSession();
  if (framed && launch.ghl.limited) Object.assign(identity, { admin: false, limited: true });
  return { identity, slackId: launch.slackId, launchId: launch.id };
}

// Every turn re-checks the live directory, so deactivating or unlinking a person ends their call on the next turn.
function assertSession(session, env, directory) {
  if (!session || session.ended || session.expires <= Date.now()) throw invalidSession();
  if (session.slackId && linkedIdentity(env, session.slackId, directory)?.userId !== session.userId) throw invalidSession();
  if (session.userId && !marketplaceIdentity(session, env, directory)) throw invalidSession();
  if (session.userId && (directory.revokedGhl(session.userId) || (session.uid && directory.userByUid(session.uid)?.ghlUserId !== session.userId))) throw invalidSession();
  if (session.donut && (!donutKey(env) || session.donut !== digest(env.DONUT_KEY))) throw invalidSession();
  // A dashboard-key session opened from a Slack admin link is person-bound, so it stays valid while that person is a mapped Slack admin.
  if (session.dashboard && (session.dashboard !== digest(env.DASHBOARD_KEY || '') ||
      !(sharedKeyAllowed(directory, env) || (session.adminSlackId && slackAdmins(directory, env).includes(session.adminSlackId))))) throw invalidSession();
  if (session.adminSlackId && !slackAdmins(directory, env).includes(session.adminSlackId)) throw invalidSession();
  const person = session.userId ? directory?.userByGhl(session.userId) : directory?.userBySlack(session.adminSlackId);
  if (person?.accessRevokedAt && (!session.issuedAt || person.accessRevokedAt > session.issuedAt)) throw invalidSession();
  return session;
}

// Jose actions by voice: change orders, estimates and texts. The pending preview lives in the session.
export function voiceAccess(session, env, directory) {
  // Legacy shared-key session. assertSession already refuses it once users exist unless A2Z_LEGACY_SHARED_KEY=1 or it is a Slack admin's.
  if (session.donut) return { admin: true, mailbox: slackMailbox(session.adminSlackId, directory, env), donut: true, ...(session.adminSlackId && { slackUserId: session.adminSlackId }) };
  if (session.dashboard) {
    const mailbox = slackMailbox(session.adminSlackId, directory, env);
    return { admin: true, mailbox, ...(session.adminSlackId && { slackUserId: session.adminSlackId }) };
  }
  const access = marketplaceIdentity(session, env, directory);
  if (!access) return { admin: false, mailbox: false };
  // Opened with a personal key that has no admin role: never more than that key.
  if (session.limited) return { ...access, admin: false };
  // Only signed, still-linked Slack sessions may use the existing Slack admin allowlist.
  // Marketplace-only sessions retain their own permissions. Desk writes are further narrowed by resolveActor.
  const slackId = session.slackId;
  const linked = slackId && linkedIdentity(env, slackId, directory)?.userId === session.userId;
  const slackAdmin = linked && slackAdmins(directory, env).includes(slackId.split(':')[1]);
  return { ...access, admin: Boolean(access.admin || slackAdmin) };
}
// Extraction only picks the job and the change out of the sentence, and Jose reads the result back before anything is written.
// A slow provider is not worth waiting for: past this budget Jose falls back to its pattern matching.
const voiceExtract = ctx => async text => {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Voice extraction timed out', 'TimeoutError')), limit(ctx.env, 'VOICE_EXTRACT_TIMEOUT_MS', 2500, 6000));
  try {
    const quick = { ...ctx, signal: AbortSignal.any([ctx.signal, deadline.signal]) };
    const { answer } = await reason(quick, [{ role: 'system', content: EXTRACT_INSTRUCTION }, { role: 'user', content: text }], { light: true });
    const raw = answer.replace(/^```(?:json)?\s*|\s*```$/g, '');
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } finally { clearTimeout(timer); }
};

// While Jose works (Desk calls take a second or two), the caller hears a short acknowledgement instead of silence.
// Only said when the work really is slow: not for a refusal, an explainer or a cancel.
// Several ways to say each acknowledgement, so Jose does not repeat himself. rotating() never says the same line twice
// in a row. ackFor takes the picker as an option and defaults to the first line, which keeps it deterministic.
const ACKS = {
  pull: ['Let me pull that up.', 'One sec, pulling that up.', 'Pulling that up now.', 'Give me a second.', 'Let me take a look.'],
  check: ['Let me check.', 'Checking now.', 'One moment, checking.', 'Let me look into that.'],
  go: ['On it.', 'Doing that now.', 'Got it, working on it.', 'Sure, one sec.'],
};
const lastAck = new Map();
export function rotating(lines) {
  const last = lastAck.get(lines);
  const options = lines.filter(line => line !== last);
  const line = options[Math.floor(Math.random() * options.length)] ?? lines[0];
  lastAck.set(lines, line);
  return line;
}
const CONFIRM = /^\s*(?:confirm|yes[, ]+confirm)[.!]?\s*$/i;
// The approval id is a digest of the pending action, so the page never holds its content. Expiry and hold state are not part of it.
// Returns null when nothing can be approved: no pending action, expired, or set aside for a newer request.
export function approvalOf(pending, now = Date.now()) {
  if (!pending || pending.suspended || !(pending.expires > now)) return null;
  return { id: pendingIdOf(pending), expires: pending.expires };
}
export function pendingIdOf(pending) {
  const { expires, suspended, ...action } = pending;
  return createHash('sha256').update(JSON.stringify(action)).digest('hex').slice(0, 24);
}
// A pending action whose approval was already claimed is spent: no turn may treat it as open again.
const spentBy = current => Boolean(current?.pending) && (current.approved || []).includes(pendingIdOf(current.pending));
const SENT = 'That was already sent. Check the Desk.';
// Words that decide on a pending action. Said about a spent one, they get SENT. Anything else is a new request and goes on as usual.
export const DECISION = new RegExp('^\\s*(?:(?:ok(?:ay)?|sure|please|perfect|great|good|nice|alright|now|jose|hey|and|then|actually|wait|hold on|yes|yeah|yep|yup|no|nope)[,.\\s]+)*' +
  "(?:yes|yeah|yep|yup|no|nope|confirm(?:ed)?|approved?|do it|go ahead|save|submit|cancel|stop|never ?mind|i changed my mind|(?:that |it |this )?(?:looks|sounds) (?:good|great|fine|right)|that works" +
  "|don'?t(?: (?:do|save|create|send|submit)(?: (?:it|that|this))?)?|(?:create|start|make|book|save|use|send|run|undo|submit|put|add|open|confirm|approve|cancel|stop|forget|scrap) (?:it|that|this|the (?:bid|lead|opportunity|proposal|change order)))" +
  '(?: (?:in|into|on|to) the (?:(?:estimating )?desk|(?:demo )?pipeline|job))?(?:[,\\s]+(?:please|now|then|thanks|thank you|jose|for me))*[\\s.!]*$', 'i');
// The same action with the same details, whatever its preview hash or key.
const actOf = pending => createHash('sha256').update(JSON.stringify([pending.action, pending.args])).digest('hex').slice(0, 24);
// Desk answers that settle what happened. Anything else leaves the outcome unknown.
const SETTLED = [200, 202, 400, 403, 404, 409, 422];
const LOST = 'Jose lost track of the last Desk request. Check the Desk before you ask again.';
const addNotice = (held, text) => (!held ? text : held.includes(text) ? held : held + ' ' + text);
const withoutNotice = (held, text) => { const at = held?.indexOf(text) ?? -1; return at < 0 ? held : (held.slice(0, at).trim() + ' ' + held.slice(at + text.length).trim()).trim() || null; };
// Keep what a cut-off turn was saying for the next turn. `replay` remembers which turn said it.
const leaveNotice = (current, id, text) => ({ ...current, notice: addNotice(current.notice, text),
  ...(!current.notice?.includes(text) && { replay: [...(current.replay || []), { id, text }].slice(-5) }) });
// The page says this turn's answer was shown and had started to sound, so its outcome is not told again.
// Only the page knows that: an answer the server sent can still be lost on the way.
const markTold = (current, id) => {
  if (typeof id !== 'string' || !current.turns.includes(id)) return current;
  const replay = current.replay || [];
  return { ...current, told: [...(current.told || []).filter(item => item !== id), id].slice(-10), replay: replay.filter(item => item.id !== id),
    notice: replay.filter(item => item.id === id).reduce((held, item) => withoutNotice(held, item.text), current.notice ?? null) };
};
const MAYBE_DONE = 'Check the Desk first. A request just like this may already have gone through. ';
// A Desk write is a request body with dryRun false. Previews and reads say dryRun true or leave it out.
const writesToDesk = body => { try { return typeof body === 'string' && JSON.parse(body).dryRun === false; } catch { return false; } };
const approvalChanged = () => Object.assign(fault(409, 'That approval changed or was already used. Nothing was run again.'), { code: 'approval_changed' });
export function ackFor(text, { lookup = null, pending = null, context = null, now = Date.now(), pick = lines => lines[0] } = {}) {
  if (lookup) return lookup.flow || lookup.unsupported || lookup.choicesPending ? '' : pick(ACKS.check);
  if (pending && pending.expires > now && CONFIRM.test(text)) return pick(ACKS.go);
  const intent = detectIntent(text) || followUpIntent(text, context, now);
  if (!intent || intent === 'send') return '';
  return intent === 'lookup' || intent === 'texts' ? pick(ACKS.check) : pick(ACKS.go);
}

// Speech could not be turned into text by any server choice. The page then tries the browser, then typing.
const noSpeech = (status, message) => Object.assign(fault(status, message), { code: 'speech_unavailable' });

function validateWav(wav) {
  if (wav.length < 44 + 3200 || wav.length % 2 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== 16000 || wav.readUInt32LE(28) !== 32000 || wav.readUInt16LE(32) !== 2 ||
      wav.readUInt16LE(34) !== 16 || wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) {
    throw fault(400, 'Expected 16 kHz mono PCM audio.');
  }
}

async function begin(request, body, env, store, openStore, directory, countBackups, privateVoice) {
  const launch = body.launch ? launchIdentity(env, body.launch, directory) : null;
  const identity = launch?.identity || await verifiedDashboardAccess(request, env, openStore);
  if (!identity) throw fault(401, 'Dashboard sign-in required.');
  // A shared key is not a person. Once users exist it cannot open a call unless A2Z_LEGACY_SHARED_KEY=1.
  if (!identity.userId && !identity.donut && !(identity.slackUserId && slackAdmins(directory, env).includes(identity.slackUserId)) && !sharedKeyAllowed(directory, env)) throw fault(401, 'Sign in as yourself to call Jose. The shared dashboard key no longer opens calls.');
  if (identity.userId && directory.revokedGhl(identity.userId)) throw fault(403, 'This A2Z user is deactivated.');
  if ((privateVoice ? typeof privateVoice.reason !== 'function' : !reasoningProviders(env).length) || (env.MCP_KEY || '').length < 16) throw fault(503, 'Voice reasoning or MCP is not configured.');
  if (launch) {
    const claim = await store.setJSON('redeemed/' + launch.launchId, { at: Date.now() }, { onlyIfNew: true });
    if (!claim.modified) throw fault(409, launch.slackId ? 'This Slack link has already been used. Run /call-a2z again.' : 'This call link has already been used. Open Call Jose again.');
  }
  await charge(store, env, 'session', countBackups);
  const expires = Date.now() + limit(env, 'VOICE_SESSION_MINUTES', 10, 15) * 60000;
  const session = { expires, issuedAt: Date.now(), turns: [], active: null };
  if (identity.userId) {
    const { userId, companyId, activeLocation } = identity;
    const person = directory.userByGhl(userId);
    Object.assign(session, { userId, companyId, activeLocation, slackId: launch?.slackId, ...(identity.limited && { limited: true }), ...(person ? { uid: person.uid } : {}) });
  } else if (identity.donut) {
    session.donut = digest(env.DONUT_KEY);
    if (identity.slackUserId) session.adminSlackId = identity.slackUserId;
  } else {
    session.dashboard = digest(env.DASHBOARD_KEY);
    if (identity.slackUserId) session.adminSlackId = identity.slackUserId;
  }
  const token = nonce();
  const saved = await store.setJSON('session/' + digest(token), session, { onlyIfNew: true });
  if (!saved.modified) throw fault(503, 'Unable to create voice session.');
  void warmVoiceInstructions(env, openStore);
  await recordCall({ env, openStore }, { counts: { calls: 1 } });
  return json(privateVoice ? { token, expires, stt: ['private'], tts: { engine: 'private' } } :
    { token, expires, stt: speechModes(env), tts: ttsConfig(env), ...voicePass(env, expires) });
}

function turnInput(body) {
  if (!Array.isArray(body.history) || body.history.length > 6 || body.history.length % 2 ||
      body.history.some((item, i) => !item || item.role !== (i % 2 ? 'assistant' : 'user') ||
        typeof item.content !== 'string' || item.content.length > 1600)) throw fault(400, 'Invalid conversation history.');
  const history = body.history.map(({ role, content }) => ({ role, content }));
  if ((typeof body.text === 'string') === (typeof body.audio === 'string')) throw fault(400, 'Supply text or audio.');
  // prefix: words the caller already said that Jose held back because the sentence was unfinished. force: answer now, do not hold.
  const prefix = typeof body.prefix === 'string' ? body.prefix.trim().slice(0, 1000) : '';
  const force = body.force === true;
  if (typeof body.text === 'string') {
    if (!body.text.trim() || body.text.length > 1000) throw fault(400, 'Invalid question.');
    return { text: body.text.trim(), history, prefix, force };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body.audio)) throw fault(400, 'Invalid audio.');
  const wav = Buffer.from(body.audio, 'base64');
  if (wav.length > maxAudio) throw fault(413, 'Audio is too long.');
  validateWav(wav);
  return { wav, history, prefix, force };
}

const WRITE_MS = 30000;

// Every result says which approval is open now, or null, so the page never keeps a stale one.
async function answerTurn(request, body, env, store, key, fetchImpl, openStore, emit = null, directory, privateVoice) {
  const response = await turn(request, body, env, store, key, fetchImpl, openStore, emit, directory, privateVoice);
  let current;
  // The turn is done. A failed read here must not turn its answer into an error.
  try { current = (await store.getWithMetadata(key, { type: 'json' }))?.data; } catch { return response; }
  // A spent action is not open, so it is not offered again.
  const approval = spentBy(current) ? null : approvalOf(current?.pending);
  return json({ ...(await response.json()), approval: approval ?? null });
}

async function turn(request, body, env, store, key, fetchImpl, openStore, emit = null, directory, privateVoice) {
  const callerSignal = request.signal; // `request` is reused below for the rewritten question
  const { text, wav, history, prefix, force } = turnInput(body);
  const clicked = typeof body.approvalId === 'string' ? body.approvalId : null;
  const modes = speechModes(env);
  if (wav && !privateVoice && !modes.some(mode => mode !== 'browser')) throw noSpeech(503, 'Server transcription is unavailable.');
  const session = await update(store, key, current => {
    assertSession(current, env, directory);
    // A repeated turn id is refused, never run again. The page reuses the id on a retry, so this is the once-only guard.
    if (current.turns.includes(body.id)) throw Object.assign(fault(409, 'Jose already has that message. It was not run again.'), { code: 'already_handled' });
    if (current.turns.length >= limit(env, 'VOICE_SESSION_TURNS', 20, 60)) throw fault(429, 'Session turn limit reached.');
    // A click on a spent action is refused here, before any claim.
    if (clicked !== null && spentBy(current) && pendingIdOf(current.pending) === clicked) throw Object.assign(fault(409, SENT), { code: 'approval_changed' });
    // A click must name the pending action it means. Refused here, before any claim.
    if (clicked !== null && approvalOf(current.pending)?.id !== clicked) throw approvalChanged();
    return { ...markTold(current, body.told), turns: [...current.turns, body.id], active: body.id };
  });
  // The pending action this turn read. The claim below only takes that one.
  const pendingId = approvalOf(session.pending)?.id ?? null;
  // One claim, inside one update. It needs the turn still active and the pending action unchanged and unused.
  // A failure before this point claims nothing, so the person can confirm again. After it, the outcome is unknown and it is never run again.
  async function claimApproval() {
    await update(store, key, current => {
      assertSession(current, env, directory);
      const used = current.approved || [];
      if (pendingId === null || current.active !== body.id || approvalOf(current.pending)?.id !== pendingId || used.includes(pendingId)) throw used.includes(pendingId) ? Object.assign(fault(409, 'It may already be done. Check the Desk first.'), { code: 'approval_changed' }) : approvalChanged();
      return { ...current, approved: [...used, pendingId].slice(-20), claimed: body.id, sent: [...(current.sent || []), actOf(current.pending)].slice(-10) };
    });
  }
  // Every Desk write this turn goes through here, so the first one claims the pending action before it leaves.
  // A refused claim stops every later write and the turn answers approval_changed. Previews and reads pass straight through.
  let deskRefused = null, claimedWrite = false, settled = false, outcomeSaved = false, outcome = null, noticed = false;
  const deskWrites = async (url, init) => {
    if (deskRefused) throw deskRefused;
    if (!claimedWrite && writesToDesk(init?.body)) {
      if (signal.aborted) throw fault(409, 'Voice turn interrupted.');
      claimedWrite = true;
      try { await claimApproval(); } catch (error) { deskRefused = error; throw error; }
      // Once claimed, the write is not tied to the caller or to a newer turn. It has its own limit, and its outcome is saved.
      const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(WRITE_MS) });
      settled = SETTLED.includes(response.status) && await response.clone().json().then(() => true, () => false);
      return response;
    }
    return fetchImpl(url, init);
  };
  const controller = new AbortController();
  const runKey = key + '/' + body.id;
  running.set(runKey, controller);
  // Finding the answer has 25 seconds. Speaking it has its own time, so a long reply on a busy voice computer never ends the call.
  const late = new AbortController();
  const expire = ms => setTimeout(() => late.abort(new DOMException('Voice turn timed out', 'TimeoutError')), Math.max(0, Math.min(ms, session.expires - Date.now())));
  let clock = expire(25000);
  const signal = AbortSignal.any([controller.signal, request.signal, late.signal]);
  const ctx = { env, signal, fetchImpl, openStore, ...(privateVoice && { localReason: privateVoice.reason || (async () => { throw fault(503, 'Local reasoning is unavailable.'); }) }) };
  function answerReady() {
    clearTimeout(clock);
    clock = expire(SPEECH_MS + 4000);
    ctx.speechUntil = Date.now() + Math.min(SPEECH_MS, session.expires - Date.now() - 1000);
  }
  async function currentTurn() {
    // A claimed write keeps going when the caller leaves; its outcome is saved below.
    if (!claimedWrite) signal.throwIfAborted();
    directory = await accessDirectory(env, openStore);
    if (!claimedWrite) signal.throwIfAborted();
    const current = assertSession((await store.getWithMetadata(key, { type: 'json' }))?.data, env, directory);
    // A turn that already claimed an approval finishes it, even if a newer turn started; its outcome must be saved.
    if (current.active !== body.id && current.claimed !== body.id) throw fault(409, 'Voice turn interrupted.');
  }
  // Spoken reply. With audioStream the pieces go out as events while the rest is made; otherwise one blob as before.
  const streamAudio = !privateVoice && emit && body.speak === true && body.audioStream === true && ttsStreaming(env);
  let sentenceAudio = null;
  async function audioOut(answer) {
    if (body.speak !== true) return { audio: null };
    if (privateVoice) {
      await currentTurn();
      try {
        const wav = await privateVoice.synthesize({ session, directory, turnId: key + '/' + body.id,
          payload: answer, signal });
        return { audio: { type: 'audio/wav', base64: wav.toString('base64') } };
      } catch { signal.throwIfAborted(); return { audio: null }; }
    }
    if (!streamAudio) return { audio: await synthesize(ctx, answer) };
    answerReady();
    const started = performance.now();
    let firstMs = null;
    const { sent, complete, unspoken } = await synthesizeStream(ctx, answer, chunk => {
      firstMs ??= Math.round(performance.now() - started);
      emit({ type: 'audio', kind: 'answer', ...chunk });
    }, { before: currentTurn });
    return { audio: null, audioChunks: sent, audioComplete: complete, ...(unspoken && { unspoken }), ttsFirstMs: firstMs };
  }
  try {
    if (await charge(store, env, 'turn', fetchImpl.countBackups)) ctx.fetchImpl = fetchImpl = fetchImpl.backupFirst;
    await currentTurn();
    const started = performance.now();
    const transcriptionSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    let sttBy = null;
    const said = text ?? await (privateVoice
      ? privateVoice.transcribe({ session, directory, turnId: key + '/' + body.id, payload: wav,
          signal: transcriptionSignal }).then(value => { sttBy = 'private'; return value; })
      : transcribe({ ...ctx, signal: transcriptionSignal, onProvider: name => { sttBy = name; } }, wav, modes)).catch(error => {
      signal.throwIfAborted();
      if (transcriptionSignal.aborted) throw noSpeech(504, 'Speech transcription timed out. Try again.');
      throw noSpeech(error.status || 502, 'Speech transcription failed. ' + (error.status === 429 ? 'Try again shortly.' : 'Try again or use text.'));
    });
    const sttMs = wav ? Math.round(performance.now() - started) : 0;
    if (!said || (wav && isNoiseTranscript(said))) return json({ transcript: '', answer: '', timings: { sttMs, ...(sttBy ? { sttBy } : {}) } });
    // Words held from an unfinished sentence continue into this one.
    const transcript = prefix && text === undefined ? joinFragments(prefix, said) : said;
    const heard = transcript;
    await currentTurn();
    // A sentence that stops mid-way ("I need you to draft...") is not a turn. Say nothing, give the turn back, and let the page
    // wait for the rest. The page sends force after a short wait, so a caller who really stopped is still answered.
    if (wav && !force && completeness(heard) === 'hard') {
      await update(store, key, current => ({ ...current, turns: current.turns.filter(id => id !== body.id), active: current.active === body.id ? null : current.active }));
      diagnostics.record('held_sentence', { user: session.userId || 'dashboard' });
      emit?.({ type: 'held', text: heard });
      return json({ transcript: heard, answer: '', held: true, timings: { sttMs, ...(sttBy ? { sttBy } : {}) } });
    }
    if (force) diagnostics.record('forced_after_hold', { user: session.userId || 'dashboard' });
    if (wav) emit?.({ type: 'transcript', text: heard });
    // A confirmed action is never open again. Answer with what happened to it, and do not run the request again.
    const fixedReply = async answer => {
      if (streamAudio) emit({ type: 'answer', answer });
      const ttsStart = performance.now();
      const { audio, ...spoken } = await audioOut(answer);
      await currentTurn();
      return json({ answer, transcript, provider: 'jose', preset: presets.includes(body.preset) ? body.preset : 'mtd', audio, ...spoken,
        timings: { sttMs, ...(sttBy ? { sttBy } : {}), mcpMs: 0, reasoningMs: 0, ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null } });
    };
    const deciding = clicked !== null || DECISION.test(transcript);
    // The outcome of a confirmed action that finished while the call moved on. Noise or a dropped turn leaves it for the next one.
    const notice = (await store.getWithMetadata(key, { type: 'json' }))?.data?.notice;
    // A decision about a newer open action goes to that action first. The outcome then waits for the next turn.
    if (notice && !(deciding && approvalOf(session.pending) && !spentBy(session))) {
      // If the person interrupts once this is being spoken, it is not told again.
      if (streamAudio) await update(store, key, current => ({ ...current, replay: [...(current.replay || []), { id: body.id, text: notice }].slice(-5) }));
      const response = await fixedReply(notice + (deciding ? '' : ' Now, say that last part again.'));
      await update(store, key, current => current.active === body.id && current.notice?.includes(notice) ? { ...current, notice: withoutNotice(current.notice, notice), pending: spentBy(current) ? null : current.pending } : current);
      return response;
    }
    if (spentBy(session)) {
      if (deciding) return await fixedReply(SENT);
      session.pending = null; // a new request goes on; the spent action is not part of it
    }
    if (/^(?:hey[, ]+)?(?:jose[,!:.]?\s+)?can you hear me[?!.]*$/i.test(transcript)) return await fixedReply('Yes, I received your words. What do you need?');
    const access = voiceAccess(session, env, directory);
    const who = resolveActor(access, env, directory);
    const refusal = identityRefusal(who);
    if (refusal) throw fault(403, refusal);
    const operator = who.deskActor;
    const context = session.deskActor === operator ? session.deskContext : null;
    const user = operator || session.userId || 'dashboard';
    const now = Date.now();
    const openTask = session.task && now - (session.task.updatedAt || 0) < TASK_MS ? session.task : null;
    const unanswered = session.unanswered && now - session.unanswered.at < UNANSWERED_MS ? session.unanswered : null;
    const drafting = isEmailDraftStart(transcript) && !isMailRead(transcript);
    const carried = unanswered && !isMailRead(transcript) && openTask?.action !== 'draft_email' && !isEmailDraftStart(transcript) && (!isNewRequest(transcript) || continuesDraft(transcript));
    if (carried) session.task = newEmailTask(now, unanswered.text);
    if (carried || drafting) await update(store, key, current => current.active === body.id ? { ...current, unanswered: { text: carried ? unanswered.text : transcript.slice(0, 300), at: now } } : current);
    const names = (directory?.users || []).map(person => person.name).filter(Boolean);
    const callerRepeated = repeatsCaller(transcript, session.lastHeard);
    const learn = { env, openStore };
    // Counts and a masked trace of the last few turns. Flagged turns are kept for the weekly review, the rest end with the call.
    const learned = (answer, extra = {}) => ({ unanswered: null, lastNote: extra.note || null, lastAnswer: answer, lastHeard: heardKey(transcript), trace: addTrace(session.trace, extra.memory ? '[memory request]' : openTask?.action === 'draft_email' ? maskReply(transcript, openTask.awaiting, names) : transcript, extra.fact || extra.memory ? '[record details]' : answer, [...names, ...(session.task?.recipient ? [session.task.recipient] : []), ...(extra.names || [])]) });
    const deps = { env, fetchImpl, signal, openStore, cache: lookupCache, user, scope: scopeOf(access), directory, access, session, operator, text: transcript, now,
      mailbox: () => signInMailbox(access, env, { directory, fetchImpl }), readMail: true, onWait: text => emit?.({ type: 'ack', text }) };
    // A shared key acts as the configured operator for the Desk, but it does not show who is calling. It gets no name and no private memory.
    const person = who.uid && !who.shared ? directory.userByUid(who.uid) : null;
    const memory = { openStore: async () => (openStore ? openStore() : openJarvisStore(env)), env, person, directory, admin: access.admin };
    // "Remember ..." belongs to the person. An open email or bid keeps its own words ("note: protect the floor").
    // "Who am I" is answered from the verified sign-in, so it never reaches the memory parser, the model or the Desk.
    const identity = identityRequest(transcript);
    const wanted = identity || openTask?.action === 'draft_email' || isBidTalk(transcript, context, now) ? null : memoryRequest(transcript, session.lastNote);
    const kept = identity ? { answer: identityAnswer(identity, { person, who, access, env }) } : wanted ? await memoryTurn(wanted, memory) : null;
    const route = kept ? { answer: kept.answer } : await routeTurn(transcript, deps);
    await currentTurn();
    const request = route?.rewrite || transcript;
    const skipDesk = Boolean(route?.skipDesk);
    const lookup = !skipDesk && route?.answer === undefined && operator && access.admin ? deskRequest(request, '', context) : null;
    const ack = emit && route?.answer === undefined ? ackFor(request, { pick: rotating, lookup, pending: session.deskActor === operator ? session.pending : null, context }) : '';
    if (ack) {
      emit({ type: 'ack', text: ack });
    }
    const deskStarted = performance.now();
    let task = route?.task === undefined ? (session.task ?? null) : route.task;
    const read = async options => {
      const out = await readDeskGuarded(options, deps, task, now);
      task = out.task;
      return out.result;
    };
    const confirming = Boolean(session.pending) && CONFIRM.test(transcript);
    const desk = route?.answer !== undefined ? { answer: route.answer, routed: true, private: Boolean(route.private) }
      : skipDesk ? null
      : lookup ? await read(lookup)
      : await joseDesk(request, (session.deskActor ?? null) === operator ? session.pending : null, {
        env, fetchImpl: deskWrites, signal, voice: true, localOnly: Boolean(privateVoice), actor: operator || 'dashboard key', actorName: 'Jose voice',
        access: who.deskAccess, extract: voiceExtract(ctx), scoped: Boolean(operator), lastState: context,
        resolveJob: operator ? (text, job, options = {}) => {
          const query = addressIn(text) || job || projectIn(text);
          return read({ view: 'status', ...(query ? { query } : context?.jobId ? { jobId: context.jobId } : {}), ...(options.eligible && { eligible: options.eligible }) });
        } : null,
      });
    if (desk && route?.note && !desk.routed) desk.answer = route.note + ' ' + desk.answer;
    if (deskRefused) throw deskRefused;
    // A new preview of something whose outcome is not known yet. The Desk cannot tell that it is a repeat, so the person must check.
    if (desk?.pending && !settled && desk.pending !== session.pending && (await store.getWithMetadata(key, { type: 'json' }))?.data?.sent?.includes(actOf(desk.pending))) desk.answer = MAYBE_DONE + desk.answer;
    const firm = desk && !desk.private ? avoidRepeat(desk.answer, session.lastAnswer, transcript) : null;
    if (firm?.repeated) desk.answer = firm.answer;
    if (desk?.reason) diagnostics.record('lookup_' + desk.reason, { user, source: route?.source || 'estimating', reason: desk.reason });
    if (route?.source && isNewRequest(transcript) && session.pending) diagnostics.record('task_switch', { user, source: route.source });
    if (confirming) lookupCache.invalidate(user);
    // Saved only if this turn is still the live one, so a late result from an earlier turn cannot overwrite the current task.
    const saveState = mutate => update(store, key, current => {
      assertSession(current, env, directory);
      // A turn that already claimed an approval finishes it, even if a newer turn started; its outcome must be saved.
      if (current.active !== body.id && current.claimed !== body.id) throw fault(409, 'Voice turn interrupted.');
      return mutate(current);
    });
    if (desk) {
      await currentTurn();
      const deskMs = Math.round(performance.now() - deskStarted);
      const lookupMs = lookup ? deskMs : null;
      const storageStarted = performance.now();
      // A new request about something else sets any held preview aside, so a later "confirm" cannot confirm it by mistake.
      const aside = Boolean(route?.source) && isNewRequest(transcript);
      const learnt = learned(desk.answer, { memory: Boolean(kept), note: kept?.note, fact: Boolean(desk.verified || desk.private || desk.answer.length > 240), names: route?.task?.recipient ? [route.task.recipient] : [] });
      if (desk.private) learnt.lastAnswer = ''; // email text is not kept with the call
      let approval = null;
      if (claimedWrite) outcome = desk.answer;
      const act = settled && session.pending ? actOf(session.pending) : null;
      await saveState(latest => {
        const current = act ? { ...latest, sent: (latest.sent || []).filter(item => item !== act) } : latest;
        // A claimed write that outlived its turn: keep only its own outcome. A newer preview or task stays as it is.
        noticed = current.active !== body.id;
        if (noticed) {
          return { ...current, pending: current.pending && pendingIdOf(current.pending) === pendingId ? null : current.pending, notice: addNotice(current.notice, desk.answer) };
        }
        const held = (lookup && session.deskActor === operator) || desk.routed ? current.pending : desk.pending || null;
        const pending = held && aside && !held.suspended ? { ...held, suspended: true } : held;
        approval = approvalOf(pending);
        return { ...current,
          pending,
          deskActor: operator,
          deskContext: lookup || desk.state ? desk.state : context,
          task: taskAfterDesk(task, desk.state, now) ?? null, ...learnt };
      });
      outcomeSaved = true;
      const repeated = Boolean(route?.repeated || firm?.repeated);
      const counts = { tasksStarted: Number((route?.task?.action === 'draft_email' && openTask?.action !== 'draft_email') || (Boolean(desk.pending) && !session.pending)),
        tasksFinished: Number(Boolean(route?.finished) || (confirming && !desk.pending && /^Done\b/.test(desk.answer))), repeatQuestions: Number(repeated) };
      if (repeated || callerRepeated || counts.tasksStarted || counts.tasksFinished) {
        await recordCall(learn, { counts, now, miss: repeated || callerRepeated ? { kind: repeated ? 'repeat_question' : 'caller_repeat', turns: learnt.trace } : null });
      }
      const storageMs = Math.round(performance.now() - storageStarted);
      if (streamAudio) emit({ type: 'answer', answer: desk.answer, deskLinks: desk.links });
      const ttsStart = performance.now();
      const { audio, ...spoken } = await audioOut(desk.answer);
      await currentTurn();
      return json({ answer: desk.answer, ...(approval && { approval }), provider: 'jose', preset: presets.includes(body.preset) ? body.preset : 'mtd', transcript, audio, ...spoken,
        deskLinks: desk.links,
        timings: { sttMs, ...(sttBy ? { sttBy } : {}), ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null,
          ...(lookup ? { lookupMs, modelMs: 0, storageMs } : { deskMs, storageMs }) } });
    }
    const reportTrace = learned('');
    await saveState(current => ({ ...current, ...reportTrace, ...(route?.task !== undefined ? { task: route.task } : {}) }));
    if (callerRepeated) await recordCall(learn, { now, miss: { kind: 'caller_repeat', turns: reportTrace.trace } });
    diagnostics.record('turn_latency', { user, source: route?.source || 'report', ms: Math.round(performance.now() - deskStarted) });
    emit?.({ type: 'ack', text: rotating(ACKS.pull) });
    // Opt-in only: old clients and server TTS retain their existing response format.
    // clientSpeech: the app (Flutter) speaks on its own device. It gets each model sentence as it arrives and never server audio.
    const clientSpeech = Boolean(emit) && body.clientSpeech === true && body.speak !== true;
    const textStream = clientSpeech || (emit && body.textStream === true && ttsConfig(env)?.engine === 'kokoro');
    // Sentences are numbered so the page can tell a replayed one from a new one.
    let sentenceSeq = 0;
    if (streamAudio) sentenceAudio = createSpeechStream(ctx, chunk => emit({ type: 'audio', kind: 'answer', ...chunk }), { before: currentTurn });
    const personal = personalTextFor(memory);
    const remembered = await recallFor(transcript, memory);
    const result = await askVoice({ ...ctx, personal, beforeReasoning: currentTurn,
      ...(textStream || sentenceAudio ? { onSentence: async text => {
        await currentTurn();
        if (sentenceAudio) sentenceAudio.push(text);
        else emit({ type: 'sentence', text, seq: sentenceSeq++ });
      } } : {}),
    }, transcript, history, presets.includes(body.preset) ? body.preset : 'mtd', { source: route?.source, capabilities: capabilityAnswer(env, access, { readMail: true }), ...(remembered.length && { remembered, memoryRule: RECALL_RULE }) });
    await currentTurn();
    if (sentenceAudio) {
      emit({ type: 'answer', answer: result.answer });
      answerReady();
      const { ttsMs, ...spoken } = await sentenceAudio.finish();
      await currentTurn();
      return json({ ...result, transcript, ...spoken, timings: { ...result.timings, sttMs, ...(sttBy ? { sttBy } : {}), ttsMs } });
    }
    const ttsStart = performance.now();
    const { audio, ...spoken } = await audioOut(result.answer);
    await currentTurn();
    return json({ ...result, transcript, audio, ...spoken, timings: { ...result.timings, sttMs, ...(sttBy ? { sttBy } : {}), ttsMs: audio || spoken.audioChunks ? Math.round(performance.now() - ttsStart) : null } });
  } catch (error) {
    if (controller.signal.aborted || request.signal.aborted) throw fault(409, 'Voice turn interrupted.');
    if (signal.aborted && !error.status) throw fault(504, 'Voice turn timed out.');
    throw error;
  } finally {
    // The write went out, but its outcome was not saved or the caller left before the reply. The next turn tells it.
    if (claimedWrite && !deskRefused && !(outcomeSaved && noticed) && (!outcomeSaved || controller.signal.aborted || callerSignal.aborted)) {
      const leave = () => update(store, key, current => outcome !== null && current.told?.includes(body.id) ? current : leaveNotice(current, body.id, outcome ?? LOST));
      await leave().catch(leave).catch(() => {});
    }
    clearTimeout(clock);
    sentenceAudio?.cancel();
    running.delete(runKey);
  }
}

const failureOf = error => ({ status: error instanceof SyntaxError ? 400 : error.status || 503,
  error: error instanceof SyntaxError ? 'Invalid JSON.' : error.status ? error.message : 'Voice temporarily unavailable.', ...(SAFE_CODES.includes(error.code) ? { code: error.code } : {}) });
// Only these codes reach the page. Anything else from a lower layer stays on the server.
const SAFE_CODES = ['speech_unavailable', 'already_handled', 'approval_changed', 'DENIED', 'UNAVAILABLE', 'TIMEOUT', 'DELIVERY_UNKNOWN'];

// Same turn, sent as newline-delimited JSON events as it goes: transcript, ack, then the result (or an error).
// The caller opts in with { stream: true }. Without it nothing changes.
function streamTurn(request, body, env, store, key, fetchImpl, openStore, directory, privateVoice) {
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      const emit = event => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')); } catch { closed = true; }
      };
      try {
        const response = await answerTurn(request, body, env, store, key, fetchImpl, openStore, emit, directory, privateVoice);
        emit({ type: 'result', ...(await response.json()) });
      } catch (error) {
        emit({ type: 'error', ...failureOf(error) });
      } finally {
        closed = true;
        try { controller.close(); } catch { /* the caller already left */ }
      }
    },
    cancel() { closed = true; },
  });
  return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
}

export async function voice(request, { env = process.env, store, fetchImpl = fetch, voiceOrigin, openStore, privateVoice } = {}, isAsk = false) {
  if (request.method !== 'POST') return json({ error: 'POST required' }, 405, { Allow: 'POST' });
  fetchImpl = withBackupKeys(fetchImpl, { env, openStore });
  if (env.VOICE_ENABLED !== '1') return json({ error: 'Call Jose is disabled.' }, 503);
  try {
    const requestOrigin = new URL(request.url).origin;
    if (request.headers.get('origin') !== requestOrigin) throw fault(403, 'Unapproved voice origin.');
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw fault(415, 'Expected JSON.');
    const body = JSON.parse(await readBody(request, isAsk ? 550000 : 4096));
    if (!body || typeof body !== 'object') throw fault(400, 'Invalid request.');
    if (isAsk ? body.action !== 'turn' : !['prepare', 'launch', 'start', 'resume', 'end', 'cancel', 'feedback'].includes(body.action)) throw fault(400, 'Invalid voice action.');
    const target = voiceOrigin ?? origin(env);
    if (body.action !== 'launch' && requestOrigin !== target) throw fault(403, 'Unapproved voice origin.');
    const directory = await accessDirectory(env, openStore);
    // Authenticate configuration discovery without redeeming the Slack link, opening a session,
    // reading business data, or charging quotas. This lets the browser warm speech before Start.
    if (body.action === 'prepare') {
      const access = body.launch ? null : await verifiedDashboardAccess(request, env, openStore);
      if (!(body.launch ? launchIdentity(env, body.launch, directory)?.identity : access)) throw fault(401, 'Dashboard sign-in required.');
      if (!body.launch && !access?.userId && !access?.donut && !(access?.slackUserId && slackAdmins(directory, env).includes(access.slackUserId)) && !sharedKeyAllowed(directory, env)) throw fault(401, 'Sign in as yourself to call Jose.');
      return json({ tts: privateVoice ? { engine: 'private' } : ttsConfig(env) });
    }
    // Inside a HighLevel frame the microphone can be blocked. A signed-in person gets a two minute, single use link to a normal tab.
    if (body.action === 'launch') {
      const access = await verifiedDashboardAccess(request, env, openStore);
      if (!access) throw fault(401, 'Dashboard sign-in required.');
      if (voiceOrigin && env.DATA_MODE === 'sample') return json({ local: true });
      if (!access.userId && !access.donut && !(access.slackUserId && slackAdmins(directory, env).includes(access.slackUserId)) && !sharedKeyAllowed(directory, env)) throw fault(401, 'Sign in as yourself to call Jose.');
      const now = Date.now();
      const { userId, companyId, activeLocation, limited, slackUserId, donut } = access;
      const identity = userId ? { ghl: { userId, companyId, activeLocation, ...(limited && { limited }) } } : { dashboard: { slackUserId, donut: Boolean(donut) } };
      const payload = Buffer.from(JSON.stringify({ id: digest(nonce()), issuedAt: now, expires: now + 120000, origin: target, ...identity })).toString('base64url');
      const signature = userId ? signFrameLaunch(env, payload) : signDashboardLaunch(env, payload, Boolean(donut));
      return json({ url: target + '/voice.html#launch=' + payload + '.' + signature.toString('base64url') });
    }
    store ||= stateStore(env);
    if (body.action === 'start') return await begin(request, body, env, store, openStore, directory, fetchImpl.countBackups, privateVoice);
    const token = request.headers.get('x-a2z-voice') || '';
    if (!issueKey.test(token)) throw invalidSession();
    const key = 'session/' + digest(token);
    if (body.action === 'resume') {
      const { expires } = assertSession((await store.getWithMetadata(key, { type: 'json' }))?.data, env, directory);
      return json(privateVoice ? { expires, stt: ['private'], tts: { engine: 'private' } } :
        { expires, stt: speechModes(env), tts: ttsConfig(env), ...voicePass(env, expires) });
    }
    if (body.action === 'feedback') {
      const session = assertSession((await store.getWithMetadata(key, { type: 'json' }))?.data, env, directory);
      // Explicit feedback from the caller about one turn. Wording is kept only if the caller typed a note.
      const ok = diagnostics.feedback(session.userId || 'dashboard', String(body.id || '').slice(0, 40), body.kind, body.note);
      if (!ok) throw fault(400, 'Unknown feedback kind.');
      await recordCall({ env, openStore }, { counts: { wrongAnswers: 1 }, miss: { kind: body.kind, turns: session.trace, note: typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '' } });
      return json({ ok: true });
    }
    if (body.action !== 'end' && !uuid.test(body.id || '')) throw fault(400, 'Invalid turn ID.');
    if (body.action === 'turn') return body.stream === true ? streamTurn(request, body, env, store, key, fetchImpl, openStore, directory, privateVoice) : await answerTurn(request, body, env, store, key, fetchImpl, openStore, null, directory, privateVoice);    let last = null;
    await update(store, key, session => {
      last = assertSession(session, env, directory);
      if (body.action === 'end') return { ...session, ended: true, active: null };
      const current = body.told === true ? markTold(session, body.id) : session;
      return current.active === body.id ? { ...current, active: null } : current;
    });
    if (body.action === 'cancel') running.get(key + '/' + body.id)?.abort();
    else for (const [id, controller] of running) {
      if (id.startsWith(key + '/')) controller.abort();
    }
    // Hanging up with a question still open is a miss worth reading.
    if (body.action === 'end' && last?.task?.action === 'draft_email' && last.task.awaiting && Date.now() - (last.task.updatedAt || 0) < TASK_MS) {
      await recordCall({ env, openStore }, { miss: { kind: 'quit_mid_task', turns: last.trace } });
    }
    return json({ ok: true });
  } catch (error) {
    const failure = failureOf(error);
    return json({ error: failure.error, ...(failure.code ? { code: failure.code } : {}) }, failure.status);
  }
}

export default (request, context) => voice(request, context);
export const config = { path: '/api/voice' };
